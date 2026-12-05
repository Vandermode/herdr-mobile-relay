import { expect, test } from 'bun:test';
import { launchCompanion } from './mod/launcher.js';

for (const [platform, wsl, home, expected] of [
  ['macos','','/Users/J Smith/.config/herdr-app','/Users/J Smith/.config/herdr-app/mods/remote-control/bin/herdr-remote-control'],
  ['windows','','C:\\Users\\J Smith\\Herdr','C:\\Users\\J Smith\\Herdr\\mods\\remote-control\\bin\\herdr-remote-control.exe'],
  ['windows','Ubuntu','C:\\Users\\J Smith\\Herdr','/windows/c/Users/J Smith/Herdr/mods/remote-control/bin/herdr-remote-control.exe'],
]) {
  test('starts a local companion on '+platform+' '+wsl, async () => {
    const calls:string[] = [];
    await launchCompanion(async (cmd:string, argv:string[], opts:{on:null})=>{
      calls.push(cmd);
      expect(opts.on).toBeNull();
      if (cmd==='/usr/bin/wslpath') {
        expect(argv).toEqual(['-u','C:\\Users\\J Smith\\Herdr\\mods\\remote-control\\bin\\herdr-remote-control.exe']);
        return {code:0, stdout:expected+'\n'};
      }
      expect(argv).toEqual(['--launch']);
      return {code:0, stdout:''};
    },home,platform,wsl);
    expect(calls).toEqual(wsl ? ['/usr/bin/wslpath',expected] : [expected]);
  });
}
