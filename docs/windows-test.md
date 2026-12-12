# Windows 확인 목록

이 Mac에서는 Windows 실행을 확인하지 못했다(교차 빌드만 함). 개인 Windows 노트북에서 아래 순서로 본다.
각 줄 끝의 결과를 적어 주면 고친다.

1. `peek-setup-0.3.0-win-x64.exe` 실행 (ARM 노트북이면 `-arm64`). SmartScreen이 뜨면 "추가 정보 → 실행".
   - 결과: 설치 창 없이 바로 peek 창이 뜨는가 / 백신이 막는가
2. 창 왼쪽 아래에 "CLI 설치 실패" 같은 문구가 있는가. 없으면 정상.
3. **새** PowerShell을 열고:
   ```powershell
   peek ping --json
   ```
   - 결과: `{"version":"0.3.0",...}` 가 나오는가 / `unauthorized`(파이프 소유자 확인 실패)가 나오는가
4. 아무 폴더에 HTML 하나 만들고 띄우기:
   ```powershell
   cd $env:TEMP; '<h1>hi</h1><script>document.body.append(location.href)</script>' | Out-File -Encoding utf8 t.html
   peek t.html --wait --json
   ```
   - 결과: 창에 hi와 주소가 보이는가, `status` 값
5. peek 창을 닫고(트레이 없음, 앱 종료) 다시 `peek t.html` → 앱이 자동으로 뜨는가 (최대 15초)
6. 영상: 휴대폰·맥에서 찍은 `.mov`/`.mp4` 하나를 `peek 파일` → 재생되는가 (H.265는 PC 하드웨어에 따라 안 될 수 있음)
7. 한글·공백 경로: `peek "C:\Users\<나>\바탕 화면\보고서 v2.md"`
8. 파일 탐색기에서 파일을 peek 창으로 끌어다 놓기 → 열리는가
9. `Ctrl+Alt+P`로 창 숨기기/보이기
10. WSL이 있으면 WSL 셸에서 `peek /mnt/c/Users/<나>/AppData/Local/Temp/t.html`
    먼저 WSL에서 리눅스용 peek을 설치한다(앱에 들어 있음):
    ```sh
    LAD=$(wslpath "$(cmd.exe /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r')")
    install -m755 "$LAD/Programs/peek/resources/bin/wsl/peek" ~/.local/bin/peek
    ```
11. Codex·Claude Code가 스킬을 보는가: 에이전트에게 "만든 html peek으로 보여줘"
    - 결과: 왼쪽 목록에 "Codex · <프로젝트>" / "Claude Code · <프로젝트>" 묶음으로 뜨는가
12. 키보드(맥에서도 실제 키로 아직 확인 못 함): `Ctrl+K` 팔레트, `Ctrl+Tab` 누른 채 Tab 여러 번 → Ctrl 떼면 선택,
    `Alt+←/→` 뒤로·앞으로, `Ctrl+\` 나란히. 미리보기 안을 클릭해 둔 상태에서도 되는가
13. 같은 md 파일을 메모장으로 두 번 고쳐 저장 → 제목 옆 `r3 ▾` → r1 비교 → "변경점"
