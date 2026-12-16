const EXECUTABLE_EXTENSIONS = new Set([
    // Shell and scripting
    'sh',
    'bash',
    'zsh',
    'fish',
    'csh',
    'ksh',
    'command',
    'tool',
    'py',
    'pyw',
    'rb',
    'pl',
    'php',
    'js',
    'jse',
    'mjs',
    'cjs',
    'vbs',
    'vbe',
    'wsf',
    'wsh',
    'ps1',
    'psm1',
    'bat',
    'cmd',
    'hta',
    // macOS bundles, automation and installers
    'app',
    'terminal',
    'scpt',
    'scptd',
    'applescript',
    'workflow',
    'action',
    'pkg',
    'mpkg',
    'dmg',
    'webloc',
    'inetloc',
    'fileloc',
    // Windows binaries, installers and shortcuts
    'exe',
    'com',
    'scr',
    'cpl',
    'msi',
    'msix',
    'appx',
    'lnk',
    'url',
    'reg',
    'jar',
    'jnlp',
    'pif',
    'msc',
    'chm',
    'scf',
    'vb',
    'ws',
    'sct',
    'wsc',
    'application',
    'appref-ms',
    'msp',
    'gadget',
    'xll',
    'diagcab',
    'settingcontent-ms',
    // Linux launchers and packages
    'desktop',
    'appimage',
    'run',
    'deb',
    'rpm',
]);
const BUILT_IN_PREVIEW_EXTENSIONS = new Set(['html', 'htm', 'xhtml', 'shtml', 'svg', 'svgz']);
/**
 * Windows takes everything after the last dot as the extension, even when the name starts with it:
 * `.exe` and `.cmd` still run. Ordinary dot files such as `.bashrc` or `.env` carry no extension
 * listed here, so they stay allowed.
 */
function extensionOf(segment) {
    const dot = segment.lastIndexOf('.');
    return dot >= 0 ? segment.slice(dot + 1).toLowerCase() : '';
}
const WINDOWS_RESERVED_STEM = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/iu;
/** Longest local name kept, in UTF-16 units; every common file system allows 255. */
const MAX_LOCAL_NAME = 200;
/**
 * The name a remote file gets on this Desktop. Remote names are POSIX bytes; Windows refuses or
 * reinterprets some of them: `a.txt:x.exe` names an alternate data stream, trailing dots and
 * spaces are dropped (`run.sh.` becomes `run.sh`), and device names such as `NUL.txt` open a
 * device. The same name is used on every platform so policy and tests do not depend on the OS,
 * and the external-open policy judges this name, not the remote one.
 */
export function sshLocalCopyFileName(remoteName) {
    let name = remoteName.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/gu, '_').replace(/[. ]+$/u, '');
    if (!name)
        return 'file';
    const dot = name.indexOf('.');
    const stem = (dot < 0 ? name : name.slice(0, dot)).replace(/ +$/u, '');
    if (WINDOWS_RESERVED_STEM.test(stem))
        name = `_${name}`;
    if (name.length > MAX_LOCAL_NAME) {
        const lastDot = name.lastIndexOf('.');
        const extension = lastDot > 0 && name.length - lastDot <= 32 ? name.slice(lastDot) : '';
        name = name.slice(0, MAX_LOCAL_NAME - extension.length).replace(/[. ]+$/u, '') + extension;
    }
    return name;
}
export function sshExternalOpenPolicy(path) {
    const segments = path.split(/[\\/]+/u).filter(Boolean);
    // Judged on the local copy's name: that is what the operating system will run or display.
    const name = sshLocalCopyFileName(segments.at(-1) ?? '');
    // Anything inside an app bundle is part of an executable.
    if (segments.slice(0, -1).some((segment) => extensionOf(sshLocalCopyFileName(segment)) === 'app'))
        return 'executable';
    const extension = extensionOf(name);
    if (EXECUTABLE_EXTENSIONS.has(extension))
        return 'executable';
    if (BUILT_IN_PREVIEW_EXTENSIONS.has(extension))
        return 'built_in_preview';
    return 'allowed';
}
//# sourceMappingURL=ssh-external-open.js.map