# peek 설계 계약

에이전트(omp, Claude Code, Codex)와 사람이 만든 파일을 옆 창에 띄워 보는 도구. macOS·Windows.
구성: Electron 앱 1개(창·렌더·상태) + Go CLI `peek`(에이전트·사람이 부르는 입구). 둘은 사용자 전용 IPC로 통신한다.

## 1. 경로

- **peek 홈**: Electron `app.getPath('userData')` (앱 이름 `peek`). macOS `~/Library/Application Support/peek`, Windows `%APPDATA%\peek`, Linux `~/.config/peek`. 환경 변수 `PEEK_HOME`이 있으면 그 경로(앱·CLI 모두).
- 홈 안의 파일
  - `token`: 64자 hex. 앱이 처음 시작할 때 만든다(macOS/Linux 권한 0600, 홈 디렉터리 0700).
  - `endpoint`: IPC 주소 한 줄. macOS/Linux `<홈>/peek.sock`, Windows `\\.\pipe\peek-<사용자이름>`.
  - `app-path`: 앱 실행 경로 한 줄. macOS는 `.app` 번들 경로, Windows는 `peek.exe`(앱) 경로. 앱이 시작할 때마다 갱신.
  - `stdin/`: `peek -`로 받은 내용 저장. `remote/`: `peek pull`로 가져온 파일.
  - `notes.jsonl`, `state.json`(목록·고정·창 위치): 앱만 쓴다.

## 2. IPC 프로토콜 (v1)

- 연결 하나에 요청 한 줄, 응답 한 줄(UTF-8 JSON + `\n`). 응답 후 서버가 연결을 닫는다.
- 요청: `{"v":1,"token":"…","id":"<무작위 문자열>","cmd":"…","args":{…}}`
- 응답: `{"id":"…","ok":true,"result":{…}}` 또는 `{"id":"…","ok":false,"error":{"code":"…","message":"…"}}`
- 오류 코드: `unauthorized`, `bad_request`, `not_found`, `unsupported`, `timeout`, `internal`.
- 토큰이 틀리면 `unauthorized` 응답 후 끊는다. 요청 한 줄 최대 1 MiB.

| cmd | args | result |
|---|---|---|
| `ping` | `{}` | `{"version":"0.1.0","pid":123,"window":{"visible","focused","minimized","bounds","preview"}}` |
| `show` | `{"items":[{"path":"/abs"}\|{"url":"https://…"}],"title"?:str,"session":{"id":str,"name":str,"cwd":str},"focus":bool,"root"?:"/abs","wait":bool}` | `{"cursor":int,"items":[{"id":str,"path"?:str,"url"?:str,"kind":str,"revision":int,"status":"accepted"\|"rendered"\|"error"\|"timeout"\|"superseded","shown":bool,"errors"?:[str]}]}` (`cursor`: 지금까지의 마지막 메모 cursor, `notes --after`에 넘김) |
| `list` | `{"session"?:str,"all"?:bool}` | `{"items":[{"id","path","url","kind","title","session","sessionName","sessionTitle","agent","added","updated","pinned","shown"}]}` (시간은 RFC3339, `sessionTitle`은 7.1의 표시 제목) |
| `notes` | `{"id"?:str,"session"?:str,"after"?:int,"wait":bool,"timeout":초}` | `{"status":"received"\|"empty"\|"timeout","cursor":int,"notes":[{"note_id","artifact_id","path","revision","text","created","cursor"}]}` |
| `open` | `{"focus":bool}` | `{}` 창을 보이게 한다 |
| `dock` | `{"app"?:str(기본 "Herdr"),"side"?:"right"\|"left","ratio"?:0.2~0.8,"toggle":bool,"off":bool}` | `{"docked":bool,"target":bool,"resized":bool,"overlap":bool,"bounds"?}` 그 앱 창 옆에 붙이기. 화면 몫 `ratio`(기본 0.4)를 peek이 갖고 그 앱 창은 줄인다(macOS 전체 화면이면 풀고, 떼면 되돌림). 줄이지 못하면 겹쳐 띄움(`overlap`). `toggle`이고 붙어 있으면 떼고 peek을 숨긴다. macOS CLI는 `exec:true`와 `target`(창 위치, AX로 읽음)을 보내고, 앱은 옮길 위치 `move`(떼기면 `restore`)만 돌려준다. CLI가 System Events로 창을 옮긴 뒤 `dock-commit {"resized":bool}`로 결과를 알린다(손쉬운 사용 권한은 CLI를 실행한 앱의 것을 쓴다) |
| `shot` | `{"id"?:str,"out":"/abs.png"}` | `{"path","width","height","source":"window"\|"offscreen"}` 미리보기 화면을 PNG로 저장. 지정 id가 화면에 없거나, 창이 가려졌거나 화면이 잠겨 캡처가 안 되면 사용자 화면은 그대로 두고 숨은 창에서 그려 저장 |

- `show`의 `wait`가 true이면 실제로 화면에 띄운 항목의 로드 완료(최대 15초)까지 기다리고, 그동안 생긴 콘솔 오류·로드 실패를 `errors`에 최대 20개 넣는다. 화면에 띄우지 않은 항목은 `accepted`. 로드가 15초 안에 안 끝나면 `timeout`, 그 사이 다른 `show`가 화면을 가져가면 `superseded`(`shown:false`). CLI 종료 코드: `error` 1, `timeout` 5, 나머지 0.
- 고정(핀)한 항목을 보고 있으면 같은 세션의 새 항목도 자동 전환하지 않는다.
- `notes`는 비파괴 조회다. `after`보다 큰 cursor만 돌려준다(없으면 0, 단 `wait`이면 지금 시점). `wait`면 없을 때 새 메모가 "보내기" 될 때까지 기다리고, `timeout`이 지나면 `status:"timeout"`.
- `list`는 `session`이 있고 `all`이 아니면 그 세션 항목만 준다.
- `kind`: `html`, `markdown`, `image`, `video`, `audio`, `pdf`, `csv`, `text`, `url`, `other`.

## 3. CLI `peek`

```
peek <경로|URL>... [--session 이름] [--focus] [--root 디렉터리] [--title 제목] [--wait] [--json]
peek - [--name 파일이름.md]        표준입력을 파일로 저장해서 띄움
peek list [--all] [--json]
peek notes [ID] [--after N] [--wait] [--timeout 초(기본 600)] [--json]
peek shot [ID] -o 출력.png [--json]
peek open
peek pull 호스트:경로 [--dir]       scp로 가져와서 띄움(--dir면 부모 폴더째)
peek ping | version | help
```

- 상대 경로는 현재 폴더 기준 절대 경로로 바꾼다. 없는 파일이면 앱에 보내기 전에 종료 코드 4. URL은 http/https만, `file://`은 경로로 바꾼다.
- 세션: `--session` > 환경 변수 `PEEK_SESSION` > `HC_TERMINAL_ID`(값 앞에 `herdr:`) > 현재 폴더. 세션 이름은 `--session` 값 또는 현재 폴더 이름. `cwd`는 늘 현재 폴더.
- 앱 연결이 안 되면(소켓 없음·거부): `app-path`를 읽어 앱을 띄운다. macOS `open -g <번들>`(포커스 안 뺏음), Windows는 콘솔 없이 분리 실행. 100ms 간격으로 최대 15초 재연결. `app-path`가 없으면 종료 코드 3과 "peek 앱을 한 번 실행하세요" 안내.
- WSL(Linux이면서 `/proc/sys/fs/binfmt_misc/WSLInterop` 존재): PATH에서 `peek.exe`를 찾아, 경로 인수(`<경로>`, `--root`, `-o`)를 `wslpath -w`로 바꿔 다시 실행한다. WSL이 아닌 Linux는 v1에서 미지원(종료 코드 3, 안내 문구).
- 출력: 기본은 사람이 읽는 한두 줄. `--json`이면 응답의 `result`를 그대로 출력(오류면 `{"error":{…}}`).
- 종료 코드: 0 성공, 1 내부 오류, 2 사용법 오류, 3 앱에 연결 못 함, 4 파일 없음·미지원, 5 시간 초과(`notes --wait`, `show --wait`), 6 인증 실패.

## 4. 화면과 도착 정책

- 왼쪽 목록(세션별 묶음, 최신순, 고정 표시), 오른쪽 미리보기, 위쪽 바(이름·경로·원본 열기·폴더 보기·경로 복사·새로고침·항상 위), 아래 메모 칸(보내기).
- 새 항목이 오면: 비어 있거나 `focus`거나, 지금 보는 항목과 같은 세션이고 사용자가 고정(핀)하지 않았으면 바로 전환. 그 외에는 목록에 "새로 옴" 표시만. 같은 경로가 다시 오면 기존 항목의 revision을 올리고 새로 고친다.
- 창은 `focus`가 아니면 포커스를 뺏지 않는다(macOS `showInactive`). 창 위치·크기·항상 위 여부를 기억한다. 전역 단축키 `CommandOrControl+Alt+P`로 창 토글.
- 파일 끌어다 놓기로 열기. 띄운 파일이 바뀌면 부모 폴더 감시로 알아채 자동 갱신(스크롤 유지). 지운 뒤 다시 만드는 저장도 잡는다.

## 5. 렌더와 보안

- 미리보기는 앱 UI와 분리된 `WebContentsView`, 메모리 전용 세션, `sandbox`·`contextIsolation`, Node·preload·앱 IPC 없음. **JS 실행 허용, 인터넷 접근 허용.**
- 각 항목은 고유 무작위 origin `peek-artifact://<id>/`로 서빙한다. 자산 루트는 기본 파일의 폴더(`--root`로 넓힘). 루트 밖, 점(.)으로 시작하는 경로 조각(`.env`, `.git/` 등), 심볼릭 링크로 루트를 벗어나는 경로는 거부. Range 요청 지원(영상 탐색).
- 앱 내부 자원은 같은 origin의 `/__peek__/`에서 서빙(뷰어 페이지, marked, mermaid, highlight.js). HTML은 파일을 그대로 띄우고, 나머지 종류는 뷰어 페이지가 같은 origin에서 파일을 읽어 그린다.
- 막는 것(실제 취약점만): 미리보기에서 loopback·사설망(127/8, ::1, 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10, fc00::/7, fe80::/10, IPv4 매핑 IPv6, `localhost`, `*.local`, `*.internal`, 그리고 DNS 조회 결과가 이 대역인 이름) 요청, `file:` 접근, 다른 산출물 파일 읽기(화면에 있는 항목만 서빙), 루트 밖·숨김 경로(심볼릭 링크는 실제 경로까지 검사), 권한 요청(카메라·마이크·위치 등), WebRTC 로컬 IP 노출. 사용자가 직접 연 로컬 URL 항목(예: `http://localhost:3000`)은 그 origin(호스트+포트)만 허용.
- 편의 유지: 외부 링크·`window.open`은 기본 브라우저로 연다(공개 주소만, 1.5초에 한 번). 다운로드는 저장 위치를 묻는다. 전체 화면·클립보드 쓰기 허용.
- IPC: macOS는 0700 홈 안 0600 소켓, Windows는 시작할 때마다 무작위 이름의 파이프(이름은 사용자 홈의 `endpoint`에만 기록, 종료 시 삭제). CLI는 Windows에서 토큰을 보내기 전에 파이프 서버 프로세스 소유자가 자신인지 확인한다. 요청 한 줄 1 MiB(바이트), 15초 안에 요청을 끝내지 않으면 끊는다.
- Mermaid는 `securityLevel: "strict"`로 고정. 마크다운 안 HTML은 허용(HTML 산출물과 같은 격리).

## 6. 설치·설정

- 앱이 처음 시작할 때(그리고 메뉴 "CLI·스킬 설치")에 수행:
  - CLI: macOS는 `~/.local/bin/peek` → 앱 번들 안 `Resources/bin/peek` 심볼릭 링크. Windows는 `%LOCALAPPDATA%\peek\bin\peek.exe`로 복사하고 사용자 PATH에 추가.
  - 스킬: `~/.agents/skills/peek/SKILL.md` 설치. `~/.claude/skills`가 있고 `peek`가 없으면 심볼릭 링크(Windows는 복사).
- 배포: electron-builder. macOS dmg(ad-hoc 서명), Windows NSIS 사용자 단위 설치(관리자 권한 불필요).
- Go CLI 빌드 산출물: `app/resources/bin/<Node platform>-<Node arch>/peek[.exe]` (darwin-arm64, darwin-x64, win32-x64, win32-arm64, linux-x64, linux-arm64). `cli/build.sh`가 만든다.

## 7. v0.2 화면: 에이전트 세션별 세로 탭 (A안)

사용자가 고른 안: A(에이전트 세션별 세로 탭, Aside "New York" + ego lite Spaces), 묶음 단위는 에이전트 세션.
넣을 기능: 뒤로·앞으로, ⌘K 빠른 전환, ⌃Tab 최근 순 전환, 버전 기록·이전 버전 보기·비교, 두 파일 나란히(Split),
에이전트 상태(방금 보냄 / 메모 기다리는 중). 시간순 활동 피드는 넣지 않는다. 시안: `docs/design/a.png`.

### 7.1 보낸 에이전트 (CLI가 판별해 `show.session.agent`로 보냄)

`session`: `{"id","name","title"?,"cwd","project","agent":{"kind","label","session_id"?,"terminal"?,"place"?}}`

- `kind` 판별 순서: `PEEK_AGENT`(사용자 지정 이름, kind `custom`) > `OMPCODE=1` 또는 `PI_SESSION_ID`(omp) >
  `CODEX_THREAD_ID`/`CODEX_SESSION_ID`(codex) > `CLAUDECODE=1`(claude) > `HC_TERMINAL_ID`(terminal) > `cli`.
  omp는 `CLAUDECODE=1`도 함께 세우므로 omp를 먼저 본다.
- `label`: `omp`, `Claude Code`, `Codex`, `터미널`, `CLI`, 또는 `PEEK_AGENT` 값.
- `session_id`: omp `PI_SESSION_ID`, codex `CODEX_THREAD_ID`(없으면 `CODEX_SESSION_ID`), claude는 없음.
- `terminal`: `HC_TERMINAL_ID`. `place`: `hc get <terminal> --json`의 `labels.where`(예: `website / 2`), 0.5초 안에 못 얻으면 생략.
- `project`: cwd에서 위로 올라가며 찾은 `.git`이 있는 폴더 이름, 없으면 cwd 폴더 이름.
- 세션 `id`: `--session` > `PEEK_SESSION` > `<kind>:<session_id>` > `herdr:<terminal>` > cwd.
- 세션 `name`: `--session` 값, 없으면 `<label> · <project>` 뒤에 ` · <place 또는 terminal>`.
- 세션 `title`: 에이전트가 그 세션에 붙여 둔 제목. 호출마다 다시 읽어 이름이 바뀌면 따라간다. omp는 `PI_SESSION_FILE` 첫 줄의
  `{"type":"title","title"}`, Codex는 `$CODEX_HOME/session_index.jsonl`(기본 `~/.codex`) 끝 1 MiB에서 그 스레드의 마지막
  `thread_name`. Claude Code는 읽을 제목이 없어 생략. 공백을 줄이고 160자로 자른다.
- 목록에 보이는 제목(앱의 `sessionTitle`): 사람이 붙인 `--session` 이름 > 에이전트 제목 > 숫자가 아닌 Herdr 탭 이름(`place`의
  ` / ` 뒤) > `project` > `label`. 묶음 머리는 이 제목을 크게, 에이전트·폴더·위치를 작게 보인다. 좁은 레일 캡션은 omp 제목의
  태그(`🖼️ PREV: …` → `PREV`), 없으면 숫자가 아닌 첫 단어 5자.
- 앱에서 직접 연 파일(끌어다 놓기, 열기 메뉴)은 kind `manual`, label `직접 연 파일`, id `manual`.

### 7.2 앱 → UI 상태 (`state` 이벤트와 `invoke('state')` 응답)

```
{
  version, platform, userHome, setup, settings: { alwaysOnTop, lockView },
  sessions: [ { id, name, title, kind, label, project, place, cwd,   // title: 7.1의 표시 제목
                lastActive: ISO, live: bool,      // 2분 안에 보냄
                waiting: bool,                    // 이 세션 항목에 notes --wait 대기 중
                itemIds: [id…] } ],               // 세션 안 최신순. sessions는 lastActive 최신순
  items: { [id]: { id, path, url, kind, title, session, added, updated, revision,
                   revisions: [ { rev, at: ISO, available: bool } ],   // 오래된 순
                   pinned, unread, waiting: bool } },
  view: { split: bool, focus: "left"|"right",
          left:  { id, rev: null|int } | null,     // rev null = 최신
          right: { id, rev: null|int } | null,
          compare: null | { id, rev: int, mode: "side"|"diff" } },  // 비교 중이면 left=이전 rev, right=최신
  history: { canBack: bool, canForward: bool },
  status: { left: { loading, error }, right: { loading, error } },
  notes: [ … ]   // 포커스된 칸 항목의 메모(최근 30개)
}
```

### 7.3 UI → 앱 (`window.peek.invoke(channel, …args)`)

`select(id, {pane?: "left"|"right"})` 항목 띄우기(포커스 칸, 기록에 쌓임) ·
`back()` · `forward()` · `open-rev(id, rev|null)` 이전 버전 보기(null=최신) ·
`compare(id, rev, mode)` 이전 버전과 비교(mode `side`|`diff`, diff는 텍스트류만) · `compare-off()` ·
`split(on: bool, id?)` 나란히 켜기/끄기(켤 때 오른쪽에 id, 없으면 최근 본 다른 항목) · `focus-pane(pane)` · `swap-panes()` ·
`pin(id)` · `remove(id)` · `clear()` · `open-external(id)` · `reveal(id)` · `copy-path(id)` · `reload()` ·
`note(id, text)` · `toggle-top()` · `toggle-lock()` · `draft(bool)` · `open-paths([path])` · `open-dialog()` · `setup()` ·
`bounds({ left: rect, right: rect|null })` 미리보기 칸 위치(창 좌표, CSS px) ·
`context-menu({ kind: "item"|"session", id, pane? })` 우클릭 메뉴(앱이 네이티브 메뉴를 띄우고 항목 이름 목록을 돌려줌) ·
`overlay(open: bool)` 팔레트·전환기를 미리보기 위에 띄울 때 true: 앱이 미리보기 뷰를 숨기고
`{ left: dataURL|null, right: dataURL|null }` 화면 캡처를 돌려준다(UI가 그 그림을 같은 자리에 깔아 끊김 없이 보이게).

### 7.4 앱 → UI 이벤트 (`window.peek.on(name, cb)`)

- `state` (7.2)
- `command` `{ name }`: 메뉴 단축키가 눌렸을 때. name: `palette`(⌘K/Ctrl+K), `back`(⌘[ / Alt+←), `forward`(⌘] / Alt+→),
  `split`(⌘\ / Ctrl+\), `find`(⌘F → 사이드바 검색)
- `mru` `{ phase: "next"|"prev"|"commit"|"cancel" }`: ⌃Tab 누름(next), ⌃⇧Tab(prev), Ctrl 뗌(commit), Esc(cancel).
  어느 칸에 포커스가 있든 앱이 가로채 보낸다. 최근 본 순서는 UI가 `mru` 목록으로 받는다: state에 `mru: [id…]` 포함.

### 7.5 화면 규칙

- 사이드바(260px, 접기 가능): 맨 위 검색(⌘K 힌트), 그 아래 세션 묶음. 묶음 머리: 에이전트 아바타(종류별 색·글자),
  label, `project · place`, 상태 점(live 초록, waiting 노랑 "메모 기다리는 중"). 묶음은 접을 수 있고 기본 5개까지, "N개 더".
  항목 줄: 종류 배지, 제목, 오른쪽에 `rN`(버전 2 이상) 또는 상대 시간, 안 본 항목은 파란 점. 고정 항목은 세션과 별도로 맨 위 "고정".
- 위쪽 바: ‹ › ↻ / 가운데 주소창 모양 칸 = 종류 배지 + 제목 + `파일명 · rN ▾`(누르면 버전 목록: 보기 / 비교) + 오른쪽
  "보낸 쪽" 칩(아바타 + `label · project · place · 상대시간`) / 오른쪽 버튼: 나란히(⫿), 기본 앱으로 열기, 폴더에서 보기, 경로 복사, 고정.
- 나란히: 미리보기 영역을 좌우로 나누고 각 칸 위에 얇은 머리(배지·제목·보낸 쪽 아바타·닫기). 클릭한 칸이 포커스(테두리 강조).
  사이드바에서 항목을 누르면 포커스 칸에 뜬다.
- 이전 버전을 보는 중이면 미리보기 위에 띠: "r2 (3분 전) 보는 중 · 최신으로 · 비교".
  비교 중이면 띠: "r2 ↔ r5 · 나란히 | 변경점 · 끄기".
- 아래 메모 칸: 포커스 칸 항목의 메모 목록 + 입력. 그 항목에 대기 중인 에이전트가 있으면 입력칸 왼쪽에 아바타와 "omp가 메모를 기다리는 중".
- ⌘K 팔레트: 가운데 위쪽 600px 상자. 입력에 따라 항목(제목·경로·세션 이름)과 명령(나란히, 항상 위, 자동 전환, 비우기, CLI·스킬 설치)을
  퍼지 검색, ↑↓ Enter, Esc. 열 때 `overlay(true)`, 닫을 때 `overlay(false)`.
- ⌃Tab 전환기: 가운데 상자에 최근 본 항목 최대 8개(아바타·배지·제목), ⌃Tab마다 다음, Ctrl 떼면 선택.
- 키보드: ↑↓/j k 사이드바 이동, Enter 띄우기, ⌘F 검색 포커스. 모든 색은 CSS 변수(라이트·다크).
- 좁은 창(폭 1000px 미만, Herdr 옆에 붙인 상태 등): 사이드바가 44px 레일이 된다. 위 검색(⌘K), 세션마다 아바타 + 아래 짧은 이름
  (`--session` 이름, 없으면 프로젝트의 첫 단어, 겹치면 번호), 점은 오른쪽 위 파랑(안 읽음)·오른쪽 아래 초록(live)/노랑(대기).
  보는 세션은 링. 아바타를 누르면 그 세션 목록(280px)이 미리보기 위로 펼쳐진다(`overlay(true)`); 행 클릭으로 열고 닫힘,
  ⇧·⌘ 클릭은 다른 칸, j/k Enter Esc. 아래는 파일 열기·자동 전환·항상 위. ⌘F는 팔레트. 폴더에서 보기·경로 복사 버튼은 숨기고 우클릭·팔레트로.
  넓은 창과 좁은 창의 사이드바 접힘 상태는 따로 기억한다.
- 창이 세로로 길면(높이 > 폭) 나란히 보기는 위아래로 나뉘고, 문구도 "위 칸·아래 칸", "위아래 바꾸기"가 된다.

## 8. 모바일 웹 (v0.4, v0.5에서 전용 포트로 변경)

폰(Herdr 모바일을 쓰는 중)에서 peek 목록·미리보기·메모를 쓴다. Mac·Windows의 peek 앱이 서버이고, Tailscale이 tailnet 안에서만 HTTPS로 중계한다. 결정: 접속은 `tailscale serve`, 폰의 HTML은 JS 허용·네트워크 요청 차단, 알림 없이 링크로 연다.

### 8.1 켜고 끄기
- 기본 꺼짐. 메뉴 "폰에서 보기(Tailscale)" 토글, CLI `peek mobile [on|off|status] [--json]`(IPC `mobile {"action":"on"|"off"|"status"}`). 상태는 `settings.mobile`에 저장해 다음 실행 때 다시 켠다.
- 켜기: (1) `tailscale status --json`으로 이 기기의 MagicDNS 이름(`Self.DNSName`)과 소유자 로그인(`User[Self.UserID].LoginName`)을 얻는다. Tailscale이 없거나 로그아웃이면 실패(`code: "unavailable"`, 이유 문구). (2) `127.0.0.1`의 빈 포트에 HTTP 서버를 연다. (3) `tailscale serve --bg --https=<포트> --set-path / http://127.0.0.1:<port>/<secret>`(serve가 `/<secret>`을 붙여 넘긴다). `<포트>`는 `settings.mobilePort`(기본 8443). `<secret>`은 peek 홈 `mobile-secret`(0600, 32바이트 hex, 한 번 만들고 유지).
- 끄기: 그 포트의 `/` 설정만 끄고 서버를 닫는다. 앱 종료 때도 끈다(설정은 켜짐 유지). 다른 포트는 건드리지 않는다. 그 포트에 peek 것이 아닌 설정이 있으면 덮어쓰지 않고 실패한다(포트 번호와 바꾸는 방법을 알려 줌). 그 포트가 Funnel(인터넷 공개)이면 켜지 않는다.
- 왜 전용 포트인가: 브라우저 출처는 호스트+포트다. v0.4는 443의 `/peek` 경로를 썼는데, 같은 443에 다른 웹 서비스(`/report` 등)가 있으면 그쪽 페이지의 JS가 같은 출처로 peek API를 읽고 메모를 보낼 수 있었다(공개 전 보안 리뷰, 2026-12-14). 경로로는 막을 수 없어 포트를 나눈다. tailnet ACL이 포트를 제한하면 폰→PC TCP 8443을 허용해야 한다.
- 0.4에서 올라올 때: 켜는 시점에 443의 `/peek`가 이 설치의 시크릿 경로를 가리키는(우리 것이 확실한) 설정이면 지운다. 다른 설정은 건드리지 않는다.
- 주소: `https://<DNSName>:<포트>/`(포트가 443이면 생략). 항목 링크 `https://<DNSName>:<포트>/i/<id>`.
- `status` 결과: `{"enabled":bool,"url":str|null,"owner":str|null,"error":str|null}`.

### 8.2 인증
- 서버는 `/<secret>/` 아래 요청만 받는다(아니면 404). 로컬의 다른 프로세스가 포트만 알아서는 못 들어오게 하는 장치다. `Host` 헤더가 이 기기의 MagicDNS 이름이어야 한다(serve는 브라우저의 Host를 그대로 넘긴다).
- `Tailscale-User-Login` 헤더가 소유자 로그인과 같아야 한다(아니면 403). 이 헤더는 `tailscale serve`가 tailnet 사용자에게 붙인다. 태그 기기·공유받은 남의 기기는 통과하지 못한다.
- 상태를 바꾸는 요청(POST)은 `X-Peek-Token` 헤더가 필요하다. UI가 `GET /api/session`으로 받는 토큰(앱 실행마다 새로 만듦). 산출물 페이지는 다른 출처라 이 응답을 읽을 수 없다.
- 모든 API 응답: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, JSON은 `application/json`.

### 8.3 경로 (`/<secret>` 접두어 생략, tailscale serve가 붙여 줌)
| 경로 | 내용 |
|---|---|
| `GET /`, `GET /i/<id>` | 모바일 UI(같은 HTML, 클라이언트가 경로를 보고 항목을 연다) |
| `GET /ui/*` | UI 정적 파일(`app/mobile/`), `manifest.webmanifest`, 아이콘 |
| `GET /api/session` | `{"token","owner","host","version"}` |
| `GET /api/state[?view=<id>]` | `{"sessions":[…],"items":{id: item},"order":[id…],"notes":{id:[note…]}}` 데스크톱 `state`와 같은 항목 모양(7.2), 메모는 항목별 최근 20개. `view`가 있으면 그 항목의 파일 감시를 다시 등록한다(앱 재시작 뒤 SSE 재연결 때) |
| `GET /api/events` | SSE. `event: state`(목록이 바뀜, 본문 없음), `event: note`(note JSON), 25초마다 `: ping` |
| `POST /api/note` | `{"id","text","revision"}` → 데스크톱 메모와 같은 저장·`peek notes` 전달. `revision`은 폰 화면에 실제로 떠 있는 버전. 20000자 제한 |
| `POST /api/read` | `{"id"}` 안 읽음 해제 |
| `GET /a/<id>/<rel>` | 산출물 파일(8.4) |
| `GET /r/<rev>/<id>/<rel>` | 보관된 버전의 파일. 버전을 경로 앞쪽에 따로 두어 `r1`이라는 실제 폴더와 헷갈리지 않는다 |
| `GET /v/<id>[?rev=N]` | 산출물을 보여 주는 페이지(8.4) |

### 8.4 산출물 보기와 보안
- 폰 브라우저는 사설망 차단을 할 수 없다. 그래서 산출물 응답에는 모두 다음 헤더를 붙인다:
  `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' <이 서버> <CDN 목록> blob:; style-src 'unsafe-inline' <이 서버> <CDN 목록>; img-src <이 서버> https: data: blob:; font-src <이 서버> <CDN 목록> data:; media-src <이 서버> https: blob:; worker-src <이 서버> blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'`
  (`unsafe-eval`·blob 스크립트는 일부러 남긴다. 인라인 스크립트가 이미 허용이라 빼도 막히는 것은 없고, Alpine·Vue 템플릿·차트 라이브러리가 깨진다. 네트워크는 `connect-src 'none'`이 막는다. blob 워커는 만든 쪽 CSP를, 서버 워커 파일은 같은 CSP 헤더를 받는다.)
  (CDN 목록: jsdelivr, unpkg, cdnjs, esm.sh, skypack, tailwindcss, Google Fonts, d3js.org, plot.ly)
  - `sandbox`(allow-same-origin·allow-popups 없음): 출처가 불투명해져 UI의 토큰·저장소에 닿지 못하고, CSP 밖으로 나가는 팝업을 못 연다. 산출물 안 링크의 새 창 열기는 폰에서 동작하지 않는다.
  - `connect-src 'none'`: fetch·XHR·WebSocket·EventSource 금지. 차트·CDN 스크립트·이미지는 된다. API를 부르는 페이지는 폰에서는 동작하지 않는다(데스크톱에서는 된다).
  - UI 응답: `default-src 'none'`에 필요한 것만 `'self'`로 연 CSP, `frame-ancestors 'none'`, `Cross-Origin-Opener-Policy: same-origin`. 산출물 응답은 `frame-ancestors <이 서버>`.
  - 남는 위험: (1) 이미지·미디어는 아무 https 주소나 불러올 수 있어, 페이지가 열렸다는 사실을 밖에 알릴 수 있고 tailnet·LAN 주소로 응답을 읽지 못하는 GET은 보낼 수 있다. (2) 산출물 iframe이 스스로 다른 사이트로 이동하면 그 페이지에는 이 CSP가 없다(UI 창은 바꾸지 못한다). (3) 같은 Mac의 다른 OS 사용자가 Tailscale serve 설정에서 시크릿을 읽을 수 있는 설치 형태라면 로컬 포트로 들어올 수 있다. 여러 사람이 쓰는 Mac은 보호 범위 밖이다.
- 서비스 거부 방지: SSE 연결 8개 상한(넘으면 가장 오래된 것을 끊음), `/v` 텍스트 렌더 동시 2개(넘으면 503), POST 본문 128 KB, `Tailscale-Funnel-Request` 헤더가 있으면 403.
- 파일 해석은 데스크톱과 같은 규칙(`resolveInRoot`: 폴더 밖·숨김·심볼릭 링크 탈출 금지)을 쓴다. 목록에 있는 항목만 서빙한다. URL 항목(`http://…`)은 폰에서 열지 않고 "데스크톱에서만" 안내.
- `/v/<id>`: 종류별 보기.
  - html: 산출물 파일을 그대로(위 CSP). UI는 `<iframe sandbox="allow-scripts">`로 넣는다.
  - markdown·text·csv·json·log: 서버가 파일 내용을 페이지 안에 JSON으로 넣고(fetch 없이), 데스크톱 `viewer.js`·`viewer.css`·vendor 라이브러리를 그대로 쓴다. 크기 한도는 데스크톱과 같다(텍스트 3 MiB, CSV 20 MiB 앞부분).
  - image·video·audio: 단순 페이지(`<img>`/`<video controls playsinline>`/`<audio>`), 파일은 `/a/…`에서 Range 지원.
  - pdf: `/a/<id>/<file>.pdf`를 그대로(브라우저 PDF 보기). UI는 iframe 대신 새 탭으로 연다.
- 버전: `?rev=N`이면 보관된 사본(데스크톱 `revFile`)을 쓰고, 그 사본이 부르는 파일은 `/r/<rev>/…`로 간다.
- 다시 연결: SSE가 끊겼다 붙으면 UI는 `GET /api/state?view=<지금 보는 id>`로 감시를 다시 등록하고, 버전이 달라졌으면 미리보기를 다시 불러온다.
- 메모 보내기: 보내는 동안 입력한 내용은 남긴다(보낸 글과 입력창이 같을 때만 비운다).

### 8.5 화면 (폰 세로 기준)
- 첫 화면: 세션별 묶음 목록(아바타·이름·프로젝트, 초록 live·노랑 메모 대기·파랑 안 읽음 점), 항목은 배지·제목·시간. 위에 검색창.
- 항목 화면: 위 바(뒤로, 배지, 제목, 버전 `rN ▾`), 가운데 산출물(가득 채움), 아래 메모 입력(보내기). 보낸 메모는 그 위에 작게 쌓인다.
- 바뀐 파일은 SSE `state`로 알고 보던 항목의 버전이 오르면 다시 불러온다.
- `/i/<id>`로 들어오면 그 항목 화면에서 시작한다(Herdr 모바일에서 링크를 누를 때).
- 라이트·다크(prefers-color-scheme), 노치 안전 영역(`env(safe-area-inset-*)`), 홈 화면 추가(manifest, apple-touch-icon). 화면 문구는 한국어.

### 8.6 에이전트 연결
- 모바일이 켜져 있으면 `show` 결과 항목에 `"mobile_url":"https://<DNSName>:<포트>/i/<id>"`를 넣는다. CLI 사람용 출력은 항목마다 `· phone: <url>`. 앱이 막 켜졌으면 `show`는 모바일 복구를 최대 3초 기다린 뒤 링크를 만든다.
- 스킬: "결과에 `mobile_url`이 있으면 답에 그 링크를 함께 적는다(사람이 폰에서 볼 수 있게)."
