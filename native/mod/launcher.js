// Herdr runs local commands inside the selected WSL distribution on Windows.
// The companion itself belongs to Windows and uses that user's credential vault.
export async function launchCompanion(exec, home, platform, wsl) {
  const windows = platform === "windows";
  let file = home + "/mods/remote-control/bin/herdr-remote-control";
  const local = {on:null, timeout:10000};
  if (windows) {
    file = file.replace(/\//g, "\\") + ".exe";
    if (wsl) {
      const translated = await exec("/usr/bin/wslpath", ["-u", file], local);
      file = translated.stdout.trim();
      if (translated.code !== 0 || !file.startsWith("/") ||
          !file.endsWith("/mods/remote-control/bin/herdr-remote-control.exe") || /[\x00-\x1f\x7f]/.test(file))
        throw Error("Could not locate the native Windows companion.");
    }
  }
  return exec(file, ["--launch"], local);
}
