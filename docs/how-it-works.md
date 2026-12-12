# peek 동작 원리

## 한 장 요약

```mermaid
flowchart LR
  A["에이전트·사람<br/>peek report.html"] --> B["peek CLI (Go)<br/>누가 보냈는지 판별"]
  B -- "사용자 전용 통로<br/>mac 소켓 / win 파이프 + 토큰" --> C["peek 앱 (Electron)"]
  C --> D["왼쪽 목록<br/>세션별 묶음·버전"]
  C --> E["미리보기 칸<br/>샌드박스 브라우저"]
  E -- "peek-artifact:// 로 파일 읽기" --> F["원본 파일 폴더"]
  E -. "메모 보내기" .-> G["peek notes --wait<br/>에이전트가 받음"]
```

## 1. 보내기: `peek 파일`

1. CLI가 상대 경로를 절대 경로로 바꾼다.
2. 환경 변수로 보낸 쪽을 알아낸다.
   - omp: `OMPCODE`, `PI_SESSION_ID`
   - Codex: `CODEX_THREAD_ID`
   - Claude Code: `CLAUDECODE`
   - Herdr: `HC_TERMINAL_ID`로 터미널을 알아내고, `hc get`으로 "website / 2" 같은 위치를 얻는다.
3. peek 홈의 `endpoint`와 `token`을 읽어 앱에 연결한다. 앱이 꺼져 있으면 `app-path`로 앱을 띄우고 최대 15초 기다린다.
4. JSON 한 줄을 보내고 JSON 한 줄을 받는다. 종료 코드로 성공·실패를 알린다.

peek 홈 위치는 macOS `~/Library/Application Support/peek`, Windows `%APPDATA%\peek`이다.

## 2. 받기: 앱

- 같은 파일이 다시 오거나 디스크에서 바뀌면 내용 서명(수정 시각+크기)을 비교한다. 달라졌으면 r2, r3…으로 사본을 남긴다(최근 10개).
- 어느 칸에 띄울지는 다음 순서로 정한다.
  1. `--focus`면 지금 보는 칸에 띄운다.
  2. 빈 칸이 있으면 거기에 띄운다.
  3. 지금 보는 세션과 같은 세션이면 그 칸을 바꾼다.
  4. 그 밖에는 목록에 파란 점만 붙인다.
- 화면에 띄운 파일은 폴더 감시와 1초 간격 확인을 함께 써서, 바뀌면 스크롤 위치를 유지한 채 다시 그린다.

## 3. 그리기: 미리보기 칸

- 앱 화면과 분리된 샌드박스 브라우저 칸이 최대 2개(나란히 보기) 있다. 메모리 전용 세션을 쓰고 Node나 앱 기능에는 접근할 수 없다.
- 파일은 `peek-artifact://<항목 id>/<경로>` 주소로 열린다. 항목마다 주소가 달라 서로의 파일을 못 읽는다.
- HTML과 PDF는 그대로 띄운다. md, 이미지, 영상, CSV, 텍스트는 같은 주소 안의 뷰어 페이지가 그린다(marked, mermaid, highlight.js, papaparse를 앱에 넣어 둠).
- **열어 둔 것:** JS 실행, 인터넷(CDN 등), 외부 링크는 기본 브라우저로.
- **막는 것:**
  - 이 컴퓨터·내부망 주소(localhost, 사설 IP, 그쪽을 가리키는 도메인)
  - `file:` 주소
  - 파일 폴더 밖이나 숨김 경로(`.env`, `.git`)
  - peek 자체 파일(토큰·사본)
  - 카메라·마이크 같은 권한
- 직접 연 개발 서버(`peek http://localhost:5173`)는 그 주소 하나만 허용한다.

## 4. 되돌려 받기: 메모

사람이 화면 아래 메모를 보내면 `notes.jsonl`에 cursor 번호와 함께 저장된다. 에이전트는 다음 명령으로 받는다.

```
peek notes <id> --after <cursor> --wait
```

메모가 오면 바로 반환되고, 시간이 지나면 timeout이 반환된다. 대기하는 동안 목록에 노란 "메모 대기"가 뜬다.

## 5. 설치되는 것

| | macOS | Windows |
|---|---|---|
| 앱 | `/Applications/peek.app` | `%LOCALAPPDATA%\Programs\peek` |
| CLI | `~/.local/bin/peek` (앱 안 실행파일 링크) | `%LOCALAPPDATA%\peek\bin\peek.exe` + PATH |
| 스킬 | `~/.agents/skills/peek`, `~/.claude/skills/peek` | 같은 위치에 복사 |

스킬 하나로 omp, Claude Code, Codex가 모두 peek을 쓴다. 에이전트는 새 세션을 시작할 때 스킬 목록을 읽기 때문에, 이미 떠 있는 세션은 스킬을 모르지만 `peek` 명령은 바로 쓸 수 있다.
