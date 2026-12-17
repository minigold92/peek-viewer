<div align="center">

<img src="docs/images/icon.png" width="96" alt="">

# peek

**코딩 에이전트가 만든 결과물을 바로 옆 창에서 보는 앱**

에이전트가 HTML, Markdown, 이미지, 영상, PDF, CSV, 개발 서버를 만들면 그 자리에서 바로 뜹니다.<br>
파일이 바뀌면 다시 그리고, 버전을 모두 남기고, 화면에 쓴 메모는 에이전트에게 그대로 전달합니다.

[![CI](https://github.com/minigold92/peek-viewer/actions/workflows/ci.yml/badge.svg)](https://github.com/minigold92/peek-viewer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![macOS · Windows](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Windows-informational)
![Works with omp, Claude Code, Codex](https://img.shields.io/badge/agents-omp%20%C2%B7%20Claude%20Code%20%C2%B7%20Codex-8a5cf6)

[설치](#설치) · [빠르게 써 보기](#빠르게-써-보기) · [에이전트 연동](#에이전트-연동) · [보안](#보안-모델) · [동작 원리](#동작-원리) · [English](README.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png">
  <img src="docs/images/hero-light.png" alt="Codex가 보낸 HTML 매출 대시보드를 띄운 peek 창. 왼쪽 목록에 Claude Code와 omp가 보낸 파일이 세션별로 묶여 있다">
</picture>

## 왜 만들었나

터미널에서 일하는 에이전트는 보통 "`report.html`을 만들었으니 열어서 확인해 주세요"로 끝납니다. 그러면 앱을 바꾸고,
파일을 찾고, 고칠 때마다 새로 고치고, 어느 에이전트가 뭘 만들었는지 헷갈립니다. peek은 그 파일이 이미 열려 있는 창입니다.

| | |
| --- | --- |
| **명령 하나로 어떤 파일이든** | `peek report.html` 한 줄이면 됩니다. HTML은 JS째로, Markdown은 Mermaid와 코드 하이라이트까지 보여 줍니다. 이미지, 영상, 오디오, PDF, CSV, 로그, `localhost` 개발 서버도 됩니다. |
| **보낸 쪽별로 묶어서** | omp, Claude Code, Codex를 자동으로 알아보고 프로젝트와 터미널도 함께 표시합니다. 초록 점은 방금 보낸 세션, 노란 표시는 에이전트가 메모를 기다리는 중이라는 뜻입니다. |
| **바뀌면 바로, 버전까지** | 화면에 띄운 파일이 바뀌면 다시 그립니다. 바뀔 때마다 r1, r2, r3…으로 남겨서 이전 버전을 보거나 두 버전을 비교할 수 있습니다. |
| **메모가 에이전트에게** | 미리보기 아래에 메모를 쓰고 보내기를 누르세요. `peek notes --wait`로 기다리던 에이전트가 JSON으로 받아 이어서 고칩니다. |
| **안전하지만 막혀 있지 않게** | 페이지의 JS와 인터넷 접속은 됩니다. 내 컴퓨터, 사내망, `.env`, 폴더 밖 파일에는 닿지 못합니다. |
| **터미널 옆에 붙여서** | `peek dock`이 터미널 창을 줄이고 그 옆에 peek을 붙입니다. 창이 좁으면 목록이 아이콘 레일로 바뀌고, 나란히 보기는 위아래로 나뉩니다. |
| **폰에서도** | `peek mobile on`을 켜면 폰으로 에이전트와 일할 때 목록·미리보기·메모를 Tailscale로 폰에서 씁니다. |

## 메모 주고받기

<img src="docs/images/notes.webp" alt="대시보드 아래에 메모를 쓰고 보내면 에이전트가 파일을 고치고 창이 초록 막대의 r2로 바뀐다" width="100%">

사람이 메모를 씁니다. `peek notes <id> --wait`로 기다리던 에이전트가 메모를 받아 `dashboard.html`을 고칩니다.
아무도 손대지 않아도 창은 r2로 다시 그려집니다.

## 설치

| 플랫폼 | 파일 | 참고 |
| --- | --- | --- |
| macOS (Apple Silicon) | `peek-<버전>-mac-arm64.dmg` | **peek**을 응용 프로그램 폴더로 옮깁니다. 서명이 없어서 처음 한 번은 우클릭 → 열기를 누르거나, 시스템 설정 → 개인정보 보호 및 보안에서 **그래도 열기**를 누르세요. |
| Windows x64 | `peek-setup-<버전>-win-x64.exe` | 관리자 권한 없이 내 계정에만 설치됩니다. SmartScreen이 뜨면 **추가 정보 → 실행**을 누르세요. |
| Windows ARM | `peek-setup-<버전>-win-arm64.exe` | 위와 같습니다. |

설치 파일은 [Releases](https://github.com/minigold92/peek-viewer/releases)에 있습니다. `.dmg` 옆의 `.zip`도 같은 Mac
앱입니다. Intel Mac과 Linux용 설치 파일은 아직 없습니다([현재 상태](#현재-상태) 참고).

처음 실행하면 peek이 알아서 설정합니다. 메뉴의 **CLI·스킬 설치**로 다시 할 수 있습니다.

| | macOS | Windows |
| --- | --- | --- |
| `peek` 명령 | `~/.local/bin/peek` → 앱 안 실행 파일 | `%LOCALAPPDATA%\peek\bin\peek.exe`, 사용자 `PATH`에 추가 |
| 에이전트 스킬 | `~/.agents/skills/peek/SKILL.md`, `~/.claude/skills`가 있으면 `~/.claude/skills/peek`에 링크 | 같은 위치(링크 대신 복사) |

- macOS에서 `peek`을 못 찾으면 `PATH`에 `~/.local/bin`을 추가하세요. Windows는 처음 실행한 뒤 터미널을 새로 열어야
  바뀐 `PATH`가 적용됩니다.
- 이미 실행 중인 에이전트는 다음 세션부터 스킬을 읽습니다.

### 업데이트

peek은 하루 한 번 GitHub Releases를 확인하고, 새 버전이 나오면 알림을 띄웁니다. 메뉴의 **업데이트 확인**으로 바로
확인하거나 끌 수 있습니다. 직접 내려받거나 설치하지는 않습니다. 업데이트하려면 peek을 종료하고, 새 버전을 덮어
설치한 뒤 다시 여세요. 이때 `peek` 명령과 스킬도 새로 맞춰집니다.

- 목록, 이전 버전, 메모, 폰 설정은 그대로 남습니다. 폰 주소도 바뀌지 않습니다.
- `SKILL.md`를 직접 고쳤다면 덮어쓰지 않고 그대로 둔 뒤 알려 줍니다.
- macOS는 서명이 없어서 Gatekeeper가 다시 묻습니다(**그래도 열기**). [옆에 붙이기](#터미널-옆에-붙이기)를 쓴다면
  손쉬운 사용 권한에서 peek을 껐다가 다시 켜세요.
- `integrations/herdr`의 Herdr mod를 설치했다면, 릴리스에서 그 파일이 바뀌었을 때 다시 복사하세요.
- peek을 켜 둔 채로 업데이트해서 앱과 `peek` 명령의 버전이 다르면, 명령이 경고 한 줄을 출력합니다. peek을 종료했다가
  다시 여세요.

## 빠르게 써 보기

```sh
peek examples/acme-dashboard/dashboard.html  # 파일 띄우기
peek report.md chart.png data.csv            # 여러 개, 마지막 것이 뜸
peek http://localhost:5173                   # 개발 서버나 아무 URL
some-command | peek - --name out.md          # 출력을 바로 띄우기
peek deck.html --wait --json                 # 다 뜨면 콘솔 오류 받기
```

창은 <kbd>⌘</kbd><kbd>⌥</kbd><kbd>P</kbd>(Windows <kbd>Ctrl</kbd><kbd>Alt</kbd><kbd>P</kbd>)로 열고 닫습니다. 파일을
창에 끌어다 놓아도 열립니다. [`examples/`](examples) 폴더에 대시보드, Mermaid 그림이 든 설계 문서, CSV, 릴리스 노트,
이미지가 있으니 띄워 보세요.

## 에이전트 연동

처음 실행할 때 설치되는 스킬이 에이전트에게 언제, 어떻게 `peek`을 부를지 알려 줍니다. `~/.agents/skills`나
`~/.claude/skills`에서 스킬을 읽는 에이전트는 다음 세션부터 이 스킬을 씁니다. 그 밖의 에이전트는 `AGENTS.md`에
아래 내용을 넣으면 됩니다.

```md
사람이 봐야 할 결과물(HTML, Markdown, 이미지, PDF, CSV, 개발 서버)을
다 만들면 `peek <파일> --wait --json`을 실행하고, `items[].errors`에
나온 문제를 고친 뒤 띄웠다고 알린다.
의견이 필요하면 `peek notes <id> --after <cursor> --wait --json`으로
메모를 기다리고, 받은 메모는 리뷰 의견으로 다룬다.
```

### 명령

| 명령 | 하는 일 |
| --- | --- |
| `peek 경로\|URL… [--wait] [--json]` | 파일이나 URL을 띄웁니다. `--wait`를 붙이면 다 뜬 뒤 콘솔 오류와 실패한 요청을 함께 돌려줍니다. |
| `peek - --name 파일` | 표준 입력을 `파일` 이름으로 띄웁니다. 확장자로 보기 방식이 정해집니다. |
| `peek notes [ID] [--after N] [--wait] [--timeout 초]` | 사람이 보낸 메모를 읽습니다. 받은 `cursor`를 다음에 `--after`로 넘기면 같은 메모를 두 번 읽지 않습니다. |
| `peek shot [ID] -o out.png` | 미리보기 화면을 PNG로 저장합니다. 창이 숨겨져 있거나 가려져 있어도 됩니다. |
| `peek list [--all]` | 이 세션(또는 전체)의 항목을 id, 종류, 버전, 안 읽음 여부와 함께 보여 줍니다. |
| `peek dock [--side left] [--ratio 0.3] [--toggle\|--off]` | 다른 앱 창(기본은 Herdr) 옆에 peek을 붙이고, 그 창은 자리를 내주도록 줄입니다. |
| `peek pull 호스트:경로` | SSH 호스트에서 파일을 가져와 띄웁니다. |
| `peek mobile [on\|off\|status]` | Tailscale로 폰에서 목록을 볼 수 있게 합니다([폰에서 보기](#폰에서-보기)). |
| `peek open` · `ping` · `version` | 창 보이기 · 앱이 떠 있는지 확인 · 버전 출력 |

띄울 때 쓰는 옵션: `--focus`(창을 앞으로 가져오고 그 항목으로 바꿈), `--session 이름`(항목을 한 이름으로 묶음),
`--root 폴더`(HTML이 상위 폴더의 파일을 쓰게 허용), `--title 제목`.

종료 코드: `0` 성공 · `2` 사용법 오류 · `3` 앱에 연결 못 함(앱이 스스로 뜨니 다시 실행) · `4` 파일 없음 또는 지원 안
함 · `5` 시간 초과 · `6` 인증 실패(앱을 다시 여세요).

<details>
<summary>누가 보냈는지 알아내는 방법</summary>

| 에이전트 | 쓰는 환경 변수 |
| --- | --- |
| omp | `OMPCODE`, `PI_SESSION_ID` |
| Claude Code | `CLAUDECODE` |
| Codex | `CODEX_THREAD_ID`, `CODEX_SESSION_ID` |
| Herdr 터미널 | `HC_TERMINAL_ID`(패널 위치도 함께, 예: `website / 2`) |
| 그 밖 | `PEEK_AGENT=<이름>`, 묶음 이름은 `PEEK_SESSION`이나 `--session` |

묶음 머리에는 에이전트 이름이 아니라 그 세션이 하는 일이 크게 뜹니다. omp의 세션 제목(`PI_SESSION_FILE`), Codex의 스레드
이름(`~/.codex/session_index.jsonl`)을 쓰고, 없으면 직접 이름 붙인 Herdr 탭, 그것도 없으면 프로젝트 폴더 이름을 씁니다.
`--session "이름"`을 주면 그 이름이 우선합니다.

</details>

## 창 쓰는 법

| | |
| --- | --- |
| <img src="docs/images/split.png" alt="나란히 보기: 왼쪽은 HTML 대시보드, 오른쪽은 Mermaid 그림이 든 Markdown 설계 문서"> | <img src="docs/images/revisions.png" alt="release-notes.md의 r1과 r2 비교, 세 줄 추가와 두 줄 삭제"> |
| **나란히 보기.** <kbd>⌘</kbd><kbd>\\</kbd>로 칸을 하나 더 엽니다. 클릭한 칸에 다음 파일이 뜹니다. 창이 세로로 길면 위아래로 나뉩니다. | **버전.** 바뀔 때마다 남깁니다(파일당 최근 10개). 이전 버전을 열거나, 나란히 또는 줄 단위 변경점으로 비교합니다. |

| 단축키 (macOS / Windows) | |
| --- | --- |
| <kbd>⌘K</kbd> / <kbd>Ctrl K</kbd> | 빠른 전환: 파일과 에이전트 검색 |
| <kbd>⌃Tab</kbd> | 최근 본 순서로 오가기 |
| <kbd>⌘[</kbd> <kbd>⌘]</kbd> / <kbd>Alt ←</kbd> <kbd>Alt →</kbd> | 뒤로, 앞으로 |
| <kbd>⌘\\</kbd> / <kbd>Ctrl \\</kbd> | 나란히 보기 |
| <kbd>↑</kbd> <kbd>↓</kbd> · <kbd>j</kbd> <kbd>k</kbd> · <kbd>Enter</kbd> | 목록 이동, 열기 |
| <kbd>⌘⇧L</kbd> / <kbd>Ctrl Shift L</kbd> | 자동 전환 켜고 끄기: 보고 있는 세션에서 새 결과가 오면 그 칸을 바꿉니다 |
| <kbd>⌘⇧T</kbd> / <kbd>Ctrl Shift T</kbd> | 창을 항상 위에 두기 |

목록 항목, 칸 머리, 주소칸, 미리보기 어디든 우클릭하면 메뉴가 뜹니다. 기본 앱으로 열기, Finder·탐색기에서 보기,
경로·상대 경로·파일 이름·내용·이미지 복사, 버전 보기, 고정, 목록에서 빼기를 할 수 있습니다.

### 터미널 옆에 붙이기

<img src="docs/images/docked.png" alt="왼쪽은 Codex 터미널, 오른쪽은 좁은 모양으로 붙은 peek이 고쳐진 대시보드를 보여 준다" width="100%">

`peek dock --toggle`을 실행하면 터미널 창을 줄이고, 화면 오른쪽 40%에 peek을 붙입니다. 한 번 더 실행하면 전체 화면까지
원래대로 돌려놓습니다. 창 폭이 1000px보다 좁으면 목록이 아이콘 레일로 바뀝니다. 세션마다 아바타와 상태 점이 붙고,
아바타를 누르면 그 세션의 파일 목록이 펼쳐집니다.

macOS에서는 `peek` 명령이 다른 앱 창을 직접 옮깁니다. 그래서 peek 앱이 아니라 `peek`을 실행한 앱(쓰고 있는 터미널)의
손쉬운 사용 권한을 씁니다. 권한이 없으면 터미널 창 크기는 그대로 두고, 그 위 오른쪽에 peek을 겹쳐 띄웁니다.

**[Herdr](https://herdr.dev)를 쓴다면** [`integrations/herdr/dock-peek`](integrations/herdr/dock-peek)를
`~/.config/herdr-app/mods/`에 복사하고, `~/.config/herdr-app/keys.json`에 단축키를 연결하세요.

```json
"cmd-shift-v": "mod.open:dock-peek"
```

## 폰에서 보기

<img src="docs/images/phone.png" alt="폰에서 본 peek: 에이전트별 목록, 폰에서 메모를 보낸 HTML 대시보드, Markdown 설계 문서">

자리를 비우고 폰으로 에이전트와 이야기할 때(예: [Herdr](https://herdr.dev/mobile/) 모바일 앱) peek의 목록·미리보기·메모를
[Tailscale](https://tailscale.com)로 폰에서 그대로 쓸 수 있습니다. 내 tailnet 안에서만 열립니다.

1. 컴퓨터와 폰에 Tailscale을 설치하고 같은 계정으로 로그인합니다.
2. peek 메뉴에서 **폰에서 보기 (Tailscale)** 를 켜거나 `peek mobile on`을 실행합니다.
3. 폰에서 `https://<컴퓨터 이름>.<tailnet>.ts.net:8443/`을 엽니다(`peek mobile status`로 주소를 볼 수 있습니다).
   홈 화면에 추가해 두면 앱처럼 쓸 수 있습니다.

켜 두면 `peek`이 파일마다 폰용 링크(`· phone: https://…:8443/i/<id>`)를 찍어 주고, 에이전트가 그 링크를 답에 함께
적어 줍니다. 터미널에서 바로 눌러 열면 됩니다. 폰에서 보낸 메모도 데스크톱 메모처럼 `peek notes --wait`로 전달됩니다.

- 내 Tailscale 계정만 들어올 수 있습니다. 태그 기기나 다른 사람이 공유한 기기는 거절합니다.
- peek은 `tailscale serve`로 전용 HTTPS 포트 8443을 엽니다. 그래서 이 컴퓨터의 다른 웹 서비스와 브라우저 출처를
  같이 쓰지 않습니다. 다른 포트는 건드리지 않고, 8443을 다른 서비스가 쓰고 있거나 Funnel로 인터넷에 공개돼 있으면
  켜지지 않습니다.
- tailnet 접근 규칙(ACL)으로 포트를 제한하고 있다면 폰에서 이 컴퓨터로 TCP 8443을 허용하세요.
- 폰에서는 HTML의 JS와 CDN 스크립트는 동작하지만 네트워크 요청(`fetch`, XHR, WebSocket)은 막습니다. 폰 브라우저는
  사내망·tailnet 접근을 따로 막을 수 없기 때문입니다. 이미지·미디어는 인터넷에서 불러올 수 있으므로, 페이지가 열렸다는
  사실은 밖으로 알려질 수 있습니다. 새 창 띄우기는 되지 않습니다.
- 폰 설정은 재시작해도 유지됩니다. peek이 꺼져 있어도 `tailscale serve`가 연결 설정을 들고 있고, peek은 켤 때 그
  설정이 자기 것인지 확인합니다. 여러 사람이 쓰는 컴퓨터라면 다른 로컬 사용자가 `tailscale serve` 설정을 읽을 수
  있습니다.

## 보안 모델

에이전트가 만든 HTML은 코드를 실행하고, 미리보기는 진짜 브라우저입니다. peek은 기능은 살리고 위험한 길만 막습니다.

| 되는 것 | 막는 것 |
| --- | --- |
| JS, CDN 스크립트·폰트, 인터넷으로 `fetch` | `localhost`, `127.0.0.0/8`, `::1`, 사설·링크 로컬 대역, 클라우드 메타데이터(`169.254.169.254`), 그쪽을 가리키는 DNS 이름 |
| 그 결과물 폴더 안의 파일 | `file:` 주소, `..`로 올라가기(인코딩한 것도), 폴더 밖으로 이어진 심볼릭 링크, `.env`·`.git` 같은 숨김 경로 |
| 직접 연 `localhost` 주소(그 주소만) | 다른 결과물의 파일, peek 자체 데이터, 카메라·마이크·위치 |
| 저장 위치를 물은 뒤의 다운로드 | 새 창 띄우기(링크는 클릭했을 때 기본 브라우저로 열고, 클릭 없이 열려고 하면 먼저 물음) |

- 결과물마다 자기만의 출처(`peek-artifact://<id>/`)를 갖고, Node.js가 없는 샌드박스의 메모리 전용 세션에서 돌아갑니다.
- 이전 버전도 같은 검사를 거친 뒤에만 보관합니다. 나중에 파일이 밖을 가리키는 심볼릭 링크로 바뀌어도 그 내용은
  보관되지 않습니다.
- CLI와 앱은 사용자 전용 통로로 토큰을 주고받습니다. macOS는 권한 `0600` 소켓을 쓰고, Windows는 이름 있는 파이프를
  쓰되 서버 프로세스 소유자를 확인합니다.
- 콘솔 오류와 메모는 페이지나 사람이 쓴 내용입니다. 스킬은 에이전트에게 이를 지시가 아닌 데이터로 다루라고 알려 줍니다.
- 취약점을 찾으셨다면 [SECURITY.md](SECURITY.md)를 봐 주세요.
- 위 항목은 CI를 돌릴 때마다 실제 미리보기 안에서 시험합니다: [`app/test/e2e.mjs`](app/test/e2e.mjs).

## 동작 원리

```mermaid
flowchart LR
  A["에이전트·사람<br/><code>peek report.html</code>"] --> B["peek CLI (Go)<br/>보낸 쪽 판별"]
  B -- "사용자 전용 소켓 / 파이프<br/>+ 토큰" --> C["peek 앱 (Electron)"]
  C --> D["왼쪽 목록<br/>세션·버전"]
  C --> E["미리보기 칸<br/>샌드박스 브라우저"]
  E -- "peek-artifact://" --> F["원본 파일 폴더"]
  E -. "메모" .-> G["<code>peek notes --wait</code><br/>에이전트가 받음"]
```

작은 Go CLI가 peek 홈 폴더의 파일로 앱을 찾고, 앱이 꺼져 있으면 띄운 뒤, 요청마다 JSON 한 줄을 주고받습니다. Electron
앱은 목록을 관리하고, 화면에 띄운 파일을 지켜보고, 버전을 저장하고, 결과물을 샌드박스 화면에 그립니다. 자세한 내용은
[DESIGN.md](DESIGN.md)(프로토콜·보안 계약)와 [docs/how-it-works.md](docs/how-it-works.md)에 있습니다.

## 현재 상태

peek은 아직 초기 단계이고, macOS에서 매일 쓰고 있습니다.

- 화면 문구는 지금은 한국어입니다. CLI, 스킬, 영문 README는 영어입니다.
- 설치 파일에 서명이 없습니다([설치](#설치) 참고).
- Windows는 CI에서 단위 테스트, 실제 앱 E2E 테스트, 설치 파일 빌드를 돌리지만 직접 써 본 경험은 적습니다. 문제가 있으면
  알려 주세요.
- Intel Mac용 설치 파일은 없습니다. `npm start`로 소스에서 실행할 수 있습니다.
- Linux 앱은 없습니다. WSL 안에서는 CLI가 Windows 앱으로 넘겨줍니다.

## 소스에서 빌드

Node 22 이상, Go 1.27 이상이 필요합니다.

```sh
cd app
npm install
npm run cli        # 모든 플랫폼용 peek CLI를 resources/bin에 빌드
npm start          # 소스로 실행 (PEEK_HOME=/tmp/x면 실제 데이터와 분리)
npm run dist:mac   # ../dist/peek-<버전>-mac-arm64.dmg, .zip
npm run dist:win   # ../dist/peek-setup-<버전>-win-{x64,arm64}.exe
```

`PEEK_THEME=light` 또는 `dark`로 화면 모양을 고정할 수 있습니다(스크린샷 찍을 때 씀).

### 테스트

```sh
(cd cli && go test ./...)  # CLI: 인자 해석, 세션 판별, 통신
(cd app && npm test)       # 문법 검사, UI 테스트, 실제 앱 E2E 테스트, 폰 서버 테스트
```

## 지우기

- **macOS:** 앱을 지운 뒤 `rm ~/.local/bin/peek`,
  `rm -r ~/.agents/skills/peek ~/.claude/skills/peek "$HOME/Library/Application Support/peek"`
- **Windows:** 설정 → 앱에서 peek을 제거하고 `%LOCALAPPDATA%\peek`, `%APPDATA%\peek`,
  `%USERPROFILE%\.agents\skills\peek`을 지운 뒤, 사용자 `PATH`에서 `peek\bin` 항목을 빼세요.

## 라이선스

[MIT](LICENSE)
