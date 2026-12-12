// Key action (mod.open): dock the peek window beside this Herdr window, or undock it when it is docked.
// peek (github.com/minigold92/peek-viewer) narrows the Herdr window to make room and gives it back on undock.
import { View, div } from "gpui-kit";
import { exec, home, window, notify, props, closeOverlay, checking } from "herdr";

// The installed peek CLI. Herdr's environment may not have ~/.local/bin on PATH.
function peekPath() {
  if (window()?.platform === "windows") {
    const local = (globalThis.process?.env?.LOCALAPPDATA) || `${home()}\\AppData\\Local`;
    return `${local}\\peek\\bin\\peek.exe`;
  }
  return `${home()}/.local/bin/peek`;
}

export default class DockPeek extends View {
  init(_props, cx) {
    if (checking()) return;
    cx.spawn(async () => {
      try {
        const r = await exec(peekPath(), ["dock", "--app", "Herdr", "--toggle", "--json"], { timeout: 30000 });
        const out = JSON.parse(r.stdout || "{}");
        if (r.code !== 0 || out.error) {
          notify({ title: "peek를 붙이지 못했습니다", body: out.error?.message ?? r.stderr.trim() ?? `종료 코드 ${r.code}`, level: "error" });
        } else if (out.docked && out.overlap) {
          notify({
            title: "peek을 Herdr 위에 겹쳐 띄웠습니다",
            body: "Herdr 창 크기를 바꾸지 못했습니다. 시스템 설정 > 개인정보 보호 및 보안 > 손쉬운 사용에서 Herdr가 켜져 있는지, 자동화에서 Herdr의 'System Events'가 허용돼 있는지 확인하세요.",
            level: "warning",
            timeout: 10000,
          });
        }
      } catch (e) {
        notify({ title: "peek이 설치되어 있지 않습니다", body: String(e?.message ?? e), level: "error" });
      }
      closeOverlay(props().overlay);
    });
  }

  render() {
    return div();
  }
}
