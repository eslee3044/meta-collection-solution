# MetaVault 원천 삭제 대응 — 적재 종료 API·UI (루나 구현 인계)

> 2026-11-29 · 설계 초안. 작업 루트 `/Users/eslee/meta-collection-solution`. 이 문서의 API는 제안이며 미구현이다. 승인된 구현 범위만 진행하고, 운영 DB·DAG 변경/배포 및 Git 커밋·푸시는 별도 지시 없이는 하지 않는다. 기존 작업 트리와 생성된 DAG를 보존한다.

**목표:** 원천에서 없어졌음이 확인된 테이블의 적재를 안전하게 종료하되 기존 Datalake 데이터와 실행 이력은 보존한다.

**구성:** FastAPI/SQLAlchemy Control Plane이 조회·승인·작업 상태와 실행 차단을 관리한다. Worker가 Airflow 상태와 메타를 멱등하게 반영한다. React는 테이블별 영향 범위와 확인된 단계만 표시한다.

## 1. 현재 동작과 범위

- `backend/app/main.py`의 `_persist_layout_changes`와 `scheduler.py`는 스냅샷 차이로 삭제 신호를 기록하고 일부 `skipped_schemas`를 제외한다. 과거 스냅샷에 대상이 없으면 diff가 없을 수 있으며, 수집 항목이 다른 스냅샷 간 단순 부재는 삭제 근거가 아니다. 현재 diff 저장은 이름으로 등록을 찾고 `(owner, table)`별 단일 항목을 선택한다. **종료 대상 매칭에는 재사용하지 않는다.**
- `apply_layout_change`는 등록 메타를 비활성화하고 `load_status=PAUSED`를 반환하지만 Airflow를 호출하지 않는다. `update_incremental_config`는 manifest를 바꾸고 재배포 상태로 돌릴 뿐 이미 배포된 파일을 멈추지 않는다. `trigger_datalake_airflow_run`은 INIT DAG를 unpause하고 트리거하므로 실행 가드가 필요하다. `delete_registered_metadata`는 메타 행만 물리 삭제한다.
- 실제 사례: Oracle `ORA_TEST` / `METAVAULT_TEST.MV_ALARM_APPROVAL_TEST_02`, 계획 3, 고객 데이터는 조회하지 않음. 원천 테이블 부재를 확인했고 조회 당시 INIT DAG만 배포되어 있음(`manual`, active, unpaused). 정기 적재는 꺼져 있었으며 실물 ST/L0 유무는 **미확인**. 테스트에서 실제 계획 3을 변경하지 말고 별도 fixture로 재현한다.
- **1차:** 관리형 Airflow의 등록별 미리보기/승인/실행 차단/정지·실행 대기/배포 해제, 등록 비활성화·갱신 종료 표시, 진행/재시도/감사. `MANIFEST_ONLY`는 읽기와 외부 운영자 확인 안내까지만 지원한다. 외부 메타는 같은 설정 저장소의 비활성화와 재조회까지 구현할 수 있는 경우만 지원하고, 미지원이면 실행 전 차단한다. PostgreSQL 대상은 읽기 전용 인벤토리; 다른 어댑터는 확인 불가로 명시하며 어떤 어댑터에도 DDL을 실행하지 않는다.
- **후속·별도 승인:** 물리 삭제(ST/L0·프로시저/파일, 메타 영구 삭제) API/버튼은 1차 미노출. 별도 영향 검토, 대상 소유/공유·의존성, 보존 기한, 백업·복원 검증, 활성 writer 0, 승인 이후 재검증, `CASCADE` 금지, 로그·감사 보존을 전제로 별도 설계. 자동 종료, 대량 종료, 자동 재개, 외부 관리 DAG 삭제도 1차 제외.

## 2. 흐름과 상태

```mermaid
flowchart LR
  A[스냅샷 삭제 후보 또는 수동 점검] --> B[실제 원천 확인 및 영향 미리보기]
  B -->|존재·미확인| C[차단: 원인 표시]
  B -->|부재 확인| D[운영자 확인 및 승인]
  D --> E[신규 적재 차단]
  E --> F[Airflow pause 검증 · 실행 대기]
  F --> G[관리 DAG 파일 배포 해제 · Airflow 비활성 확인]
  G --> H[메타 비활성화 · Datalake 보존]
  F -->|단계 실패| I[실패 단계 기록 · 실행 차단 유지]
  G -->|단계 실패| I
  H -->|단계 실패| I
```

- 원천 상태 `PRESENT | MISSING_CONFIRMED | UNKNOWN`. 상태는 커넥션 성공만으로 결정하지 않는다. Oracle은 저장된 원천 ID로 `source_engine`을 열고 서비스/PDB 및 대상 owner를 식별한 뒤 권한 있는 `DBA_OBJECTS`로 정확한 이름을 조회한다. 뷰·동의어 등 같은 이름의 객체가 있으면 종료를 차단하고 유형 변경을 검토한다. `ALL_*` 0건, `ORA-00942` 단독, 타임아웃, 권한 문제, 인스턴스 매핑 불명, 대상 스키마 불명, 동일 식별자 충돌은 `UNKNOWN`. 지원되지 않는 DBMS도 `UNKNOWN`. 사용자 표시는 코드와 안전한 안내만 제공한다.
- 대상은 **`source_id + (system_cd, instance_name, postfix, owner, table_name)`**. 등록 저장소 종류·외부 설정 식별자와 실제 원천 ID를 같이 고정한다. 계획에서 원천 ID를 직접 얻을 수 없다면 등록에 정확히 연결되는지 검증한다. 이름만으로 매치하거나 불명확한 원천으로 폴백하지 않는다. `change_id`가 있다면 원천·등록 식별자에 맞는지 검증하고 참조만 한다. 승인에 필요한 증거는 현재 카탈로그 조회다.
- 작업 상태 `STOPPING → WAITING_FOR_RUNS → UNDEPLOYING → DEACTIVATING → RETIRED`. 단계 오류는 `FAILED`와 `failed_step`, `retryable`, `error_code`를 보존한다. `block_writes`는 `FAILED` 포함 승인 이후 항상 true. Airflow 상태 `NOT_DEPLOYED | UNKNOWN | ACTIVE | PAUSED_VERIFIED | INACTIVE_VERIFIED`. 메타 `ACTIVE | INACTIVE_VERIFIED | UNKNOWN`; 데이터 정책 `PRESERVE` 단일 값, 실제 대상 인벤토리 `PRESENT | ABSENT | UNKNOWN` 별도. `RETIRED`는 Airflow와 메타 증거가 확보된 경우에만 표시한다. 과거 완료 건수와 `last_success_at`을 변경하지 않는다.

## 3. API 계약 (제안)

공통 접두사 `/api/datalake-load/retirements`. 기존 인증 사용. 읽기는 `metadata:read` 및 `jobs:read`, 변경은 `metadata:write` 및 `jobs:write` 동시 확인(관리자 wildcard는 기존 규칙에 따름). FastAPI에서 두 권한을 서버에서 실제로 검사하고 외부 메타 허용 범위도 서버에서 검증한다.

| 화면 동작 | API | 요청 / 응답 및 조건 |
|---|---|---|
| `정리 영향 확인` | `POST /preview` (200) | `{identity, change_id?}`. 조회만 수행. `identity`는 위 6개 필드. 응답 아래 참조. 확인 불가는 200 + `can_apply:false`; 입력 오류 422, 등록 없음 404. |
| `적재 종료 및 데이터 보관` | `POST /` (202) | `{identity, change_id?, preview_fingerprint, confirm:true, data_policy:"PRESERVE"}` + `Idempotency-Key`. 서버가 원천·대상 매핑은 다시 확인. 승인 및 차단 레코드 원자적 기록 후 백그라운드 진행. |
| 진행 상세 | `GET /{retirement_id}` (200) | 작업 및 개별 DAG, 가드, 메타, 보관, 최근 성공 시각, 실패/다음 행동. |
| 목록/보관 조회 | `GET /?state=RETIRED&cursor=...&limit=25` (200) | `{items,next_cursor}`. `state` 생략 시 전체. 안정적 정렬 `updated_at DESC,id DESC`의 불투명 커서, `limit` 최대 100. 기존 목록에는 식별자별 종료 요약을 일괄 결합한다. |
| `정리 재시도` | `POST /{retirement_id}/retry` (202) | `{expected_version}` + `Idempotency-Key`. `FAILED` 중 재시도 가능한 경우만 같은 작업을 재큐잉. 활성 작업 중 중복 클릭은 새 작업을 만들지 않는다. |

`preview` 응답 필수 필드: `identity`, `source:{status,checked_at,evidence_kind,reason_code}`, `plans:[{id,status,last_success_at}]`, `dags:[{plan_id,dag_id,dag_type,managed,observation,open_run_count}]`, `target:{st,l0,procedures,shared_by,inventory_status,last_success_at}` (ST/L0는 `{schema,name,existence}`; 권한 부족 상태를 빈 배열로만 내보내지 않음), `warnings`, `blocking_reasons`, `can_apply`, `preview_fingerprint`, `expires_at`. 계획이 없어도 등록만 종료 가능하나, 운영 연결/공유 리소스가 없음을 확인하지 못하면 실행을 차단한다. 건수 및 사용처 미확인은 0과 구분한다.

작업 상세/202 응답 필수: `id`, `identity`, `state`, `version`, `block_writes`, `source`, `plans`, `dags`, `metadata_status`, `target`, `data_policy`, `last_success_at`, `failed_step`, `retryable`, `error_code`, `message`, `updated_at`. 존재 여부/가드/외부 관측의 타임스탬프를 따로 기록한다. 오류 형식 `detail:{code,message}`. 미리보기 10분 유효, 정규화한 자원·등록 저장소/원천·계획/manifest revision·종료 정책을 지문화하고 시각/실행 수 같은 변화 측정값은 제외한다. 실행 시 같은 범위를 다시 확인하고 재현된 차이는 `409 PREVIEW_STALE`. 원천 `PRESENT/UNKNOWN`은 `409 SOURCE_PRESENT/SOURCE_UNVERIFIED`, 외부/충돌은 `409 UNSUPPORTED_MODE/OWNERSHIP_UNVERIFIED`, 동일 키의 다른 요청은 `409 IDEMPOTENCY_CONFLICT`. 폴링 조회는 변경 작업을 수행하지 않는다.

## 4. 구현 규칙

1. **지속 상태:** `DatalakeRetirement` 및 이벤트(승인/단계/실패/재시도)와 테이블 단위 가드. 저장소 식별자+등록 전체 키별 활성 또는 종료된 작업은 1개(유일 제약); 요청 키는 actor+action으로 스코프하고 요청 해시를 저장. 감사에는 승인자·시각, 원천 증거, 자원 매핑과 각 단계 관측을 담되 자격증명·드라이버 원문은 금지. 동일 키의 동일 본문은 현재 동일 리소스를 반환한다.
2. **경합 차단:** 승인과 적재/변경 진입점은 *같은 등록 키*의 DB 행 잠금(미존재 행도 upsert 후 잠금)으로 직렬화한다. 트리거/자동 unpause, execute(초기/정기/재시도), 생성·재배포, 스케줄 활성화, 해당 등록 재등록/변경/삭제, 해당 등록에 대한 ST/L0/프로시저 적용·기타 적재 실행 경로를 조사해 공통 가드를 적용한다. 트리거/배포 외부 쓰기는 잠금 안에서 제한 시간으로 직렬화하거나 지속 작업으로 별도 예약·차단 검증한다. 승인보다 앞서 실행권을 얻은 작업은 기존 `RUNNING` Chunk 또는 durable 실행권으로 추적하고 종료될 때까지 다음 단계로 넘어가지 않는다. 차단 시 `409 LOAD_RETIRED_OR_STOPPING`; UI 숨김만으로 대체 금지. `apply_layout_change`의 테이블/뷰 삭제 분기는 신규 정리 플로우를 안내하고 Airflow 미확인 상태에서 `PAUSED`를 반환하지 않는다. 기존 물리 메타 삭제가 관리 DAG/진행 작업을 고아로 만들 수 있으면 409로 정리 경로를 안내한다.
3. **Worker:** durable 레코드를 lease/버전 비교로 claim, 외부 I/O 중 긴 DB 트랜잭션 금지. 모든 외부 호출 후 결과 재조회 → checkpoint. `STOPPING`은 정확히 소유권이 확인된 DAG들을 pause하고 GET으로 각각 검증. `WAITING_FOR_RUNS`는 Airflow의 queued/running(및 미확정 비종료 상태), 실행권/Chunk 상태를 확인하며 자동 강제 종료하지 않는다. 이미 queued 상태가 pause 때문에 해소되지 않으면 대기 사유와 별도 운영 확인 안내; 불명은 0 처리 금지. 대기 중에 외부 관리자가 다시 unpause한 경우 재검증한다.
4. **배포 해제:** `DatalakeLoadDag` 행만으로 소유권을 단정하지 않는다. 실제 배포 루트 내 정규 파일, 예상 DAG ID와 manifest/배포 기록의 소유 증거(배포 파일 digest 또는 생성 provenance), Airflow 경로 일치를 확인한다. 당시 파일 출처를 확인할 수 없는 레거시는 `OWNERSHIP_UNVERIFIED`. 경로 조작·심볼릭 링크 금지. 검증한 생성 파일만 배포 디렉터리 밖 보관 위치로 이동하고 digest·작업 ID 기록, 스케줄러 반영을 기다리며 Airflow 비활성화 또는 정상 API에서 스케줄러 반영 이후 404를 확인한다. 파일 이동 자체/권한 오류/장애를 배포 해제 완료로 보고하지 않는다. `DELETE /dags/{id}`와 Airflow 메타 테이블 삭제 금지. 재시도 시 이미 이동한 파일은 작업 보관 기록과 live 조회로 재검증한다.
5. **완료:** 원천 재등장·저장소 설정 변경·계획/대상 소유 변동 감지 시 즉시 중단하고 차단 유지, 수동 판단(자동 복구 금지). 메타는 설정된 내부/외부 저장소의 해당 키에 테이블·컬럼을 비활성화하고 재조회. 외부 트랜잭션과 로컬 감사 갱신은 분산 원자성이 없으므로 재시도 시 외부 상태를 먼저 읽는다. 모든 조건 충족 후 계획/DAG에 `RETIRED`·`UNDEPLOYED`를 기록하고, 기존 UI 정규화가 실패/정기적재 중으로 해석하지 않도록 수정한다. 확인되지 않은 데이터는 `보관 대상 미확인`; 이 흐름 자체는 ST/L0/Parquet/프로시저에 쓰지 않는다.

## 5. 화면과 다음 행동

**진입점:** `메타 운영 관리`의 선택 테이블 상세 및 `변경 승인`의 테이블/뷰 삭제 항목에 `정리 영향 확인`. `Datalake 적재 운영`·스케줄 상태 표에서도 같은 테이블의 작업 상세로 연결. 새 최상위 메뉴 대신 기존 페이지 유지. 모달/패널 구성: 원천 확인 결과 → 영향 목록(INIT/정기, ST/L0, 프로시저, 마지막 성공, 공유/미확인) → `Datalake 데이터 보관` 고정 요약 → 확인 체크와 `적재 종료 및 데이터 보관`. 확인 전 적용 요청 없음. 권한 없으면 읽기만. 미리보기 만료 또는 대상 변경 시 다시 확인. 파괴 동작이 아니므로 danger 버튼 사용 안 함.

| 화면 상태 | 배지·다음 행동 |
|---|---|
| 후보/미확인/다시 발견 | `원천 삭제 확인 필요` / `원천 확인 불가` / `원천 존재` · 확인 또는 설정/권한 안내; 종료 실행 금지 |
| 부재 확인 + 차단 없음 | `원천 없음 확인` · 영향 목록 확인 후 종료 승인 |
| STOPPING / WAITING_FOR_RUNS | `새 적재 차단` / `기존 실행 종료 대기` · 실행 ID/마지막 확인 시각, 진행 조회 |
| UNDEPLOYING / DEACTIVATING | `Airflow 배포 해제 확인 중` / `등록 비활성화 중` · 단계 표시, 완료 토스트 금지 |
| FAILED | `정리 미완료 · 새 적재 차단 유지` · 실패 단계·원인 안내, 허용 시 `정리 재시도` |
| RETIRED | `갱신 종료` · 보관 필터에서 조회, 마지막 성공·대상 확인 상태 및 이력. 실행/배포/스케줄 버튼 없음 |

권장 상호작용: 모달 닫기/재접속 후 같은 작업 유지, 활성 단계에서만 3초 폴링 및 unmount 시 정리, 상세 오류 지속 노출, 상단 토스트로 요청 접수와 완료를 구별. 접근성: 키보드 포커스 복원, 상태 `aria-live`, 좁은 화면 내 영향 목록 줄바꿈. 기존 `DEPLOYED` Grid 표시 규칙은 운영 대상에 유지하고, 종료 상세 이력은 별도 링크로 제공한다.

## 6. 루나 구현 순서와 검증

| 순서 | 파일/접점 | 먼저 실패시킬 테스트 → 완료 기준 |
|---|---|---|
| 1 | `backend/app/models.py`, `schemas.py`, 신규 `datalake_retirement.py`, `main.py` 부트스트랩 | 동일 전체 키 동시 생성/중복 승인에서 하나만 승계. 새 테이블 추가, 기존 DB/volume 무변경. |
| 2 | `catalog/oracle.py`, `collector.py` 재사용, `datalake_retirement.py`, `main.py` | DBA 권한 있는 0건만 승인 가능, 부분 스냅샷·권한 실패·동명/다른 PDB·뷰·원천 재등장은 차단. 실제 등록 소스와 저장소 선택. |
| 3 | `main.py`, `airflow_dag_factory.py` 계약 점검, `load_service.py` 진입점 전수 추적 | 승인과 trigger/execute/deploy 경합에서 신규 작업 0; 기존 writer는 대기. 과거 run/DQ 보존. |
| 4 | `airflow_control.py`, `scheduler.py`(기존 worker 구동 방식에 연결), `datalake_retirement.py` | pause 재조회, queued/running, 폴더 밖/공유 파일 거부, 재파싱 지연, 파일 이동 후 크래시, 외부 메타 반영 후 크래시, 403/503을 안전하게 처리. Airflow DELETE/DDL 호출 0. |
| 5 | `frontend/src/App.tsx`, `DatalakeLoadOperationsPage.tsx`, `DatalakeScheduleStatusPage.tsx`, 신규 `DatalakeRetirementPanel.tsx`, `datalakeLoadStatus.js` 및 `.d.ts` | 권한/취소/미리보기 만료/이미 진행/부분 실패/종료 후 재진입 및 보관 목록. 완료 토스트는 서버 `RETIRED` 이후. |

테스트 파일 제안: `backend/tests/test_datalake_retirement.py`(검증·상태·경합), `backend/tests/test_datalake_retirement_api.py`(실제 route·권한·스키마·멱등성), `backend/tests/test_airflow_control_runtime.py`(기존 도구 회귀), `frontend/tests/datalakeRetirement.interactions.test.js`. 작업 단계마다 focused RED → GREEN, 이후 저장소 루트에서 `python -m pytest backend/tests/test_datalake_retirement.py backend/tests/test_datalake_retirement_api.py backend/tests/test_airflow_control_runtime.py -q`, `python -m pytest backend/tests -q`, `git diff --check`; 프런트엔드는 `cd frontend && node --test tests/*.test.js && npm run build`. 백엔드 로컬 의존성/DB 설정이 없으면 프로젝트 설정을 확인하고 격리 테스트 환경에서 실행한다. 문서 작성 시 제품 테스트를 수행한 것은 아니다.

**종료 기준:** 격리 Oracle/PostgreSQL 및 Airflow disposable DAG로 원천 없음/접근 불가/수동 INIT만 있음/정기 및 실행 대기/외부 메타 케이스 확인. fixture DAG 정지→비활성 관측, no new writes, 기존 run과 ST/L0 행 및 스키마 불변 확인. 브라우저에서 인증된 권한·서버 실패·갱신 종료·좁은 화면 확인. 별도 검증 에이전트는 코드 편집 없이 검증하고 실제 결과를 대조한다. Docker/배포는 승인된 격리 환경부터, 운영 리소스에는 이번 문서만으로 조치하지 않는다.
