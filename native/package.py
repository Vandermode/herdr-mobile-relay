"""Build a native Herdr Remote Control mod archive from the checked-out source."""
import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TARGETS = {
    "windows-x64": "bun-windows-x64-baseline",
    "windows-arm64": "bun-windows-arm64",
    "macos-arm64": "bun-darwin-arm64",
    "macos-x64": "bun-darwin-x64-baseline",
}

def package(platform, output):
    output.mkdir(parents=True, exist_ok=True)
    archive = output / ("herdr-remote-control-" + platform + ".zip")
    with tempfile.TemporaryDirectory() as temp:
        mod = Path(temp) / "remote-control"
        mod.mkdir()
        for name in ("main.js", "mod.json", "gpui-shell.json", "bridge.js", "launcher.js"):
            shutil.copyfile(ROOT / "native/mod" / name, mod / name)
        binary = mod / "bin" / ("herdr-remote-control.exe" if platform.startswith("windows") else "herdr-remote-control")
        binary.parent.mkdir()
        subprocess.run(["bun", "build", "--compile", "--no-compile-autoload-dotenv",
                        "--no-compile-autoload-bunfig", "--target=" + TARGETS[platform],
                        "native/sidecar.ts", "--outfile", str(binary)], cwd=ROOT, check=True)
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
            for file in sorted(mod.rglob("*")):
                if file.is_file():
                    info = zipfile.ZipInfo(file.relative_to(mod.parent).as_posix(), (2026, 1, 1, 0, 0, 0))
                    info.create_system = 3
                    info.external_attr = (0o100755 if file == binary else 0o100644) << 16
                    info.compress_type = zipfile.ZIP_DEFLATED
                    bundle.writestr(info, file.read_bytes())
    return archive

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=TARGETS)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(package(args.platform, args.output.resolve()))
