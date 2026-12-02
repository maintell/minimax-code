#!/usr/bin/env node
// Builds minimax-background-desktop.exe (ShadowDesktopHost.cpp plus its version resource) with
// the MSVC toolchain located through vswhere.
// Usage: node build.mjs --arch <x64|arm64> --output <file.exe>
// Windows only. Never installs toolchains; fails when MSVC or the Windows SDK is missing.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const LIBS = [
  'user32',
  'gdi32',
  'ole32',
  'oleaut32',
  'uuid',
  'wtsapi32',
  'dwmapi',
  'shell32',
  'advapi32',
  'taskschd',
  'windowscodecs',
  'wintrust',
  'crypt32',
  'delayimp',
];
// Not touched by `--spawn-hidden`, so child-session trampolines skip loading them at logon.
const DELAY_LOAD_DLLS = ['ole32.dll', 'oleaut32.dll', 'wtsapi32.dll', 'gdi32.dll'];
const VCVARS_ARCH = {
  x64: { x64: 'x64', arm64: 'x64_arm64' },
  arm64: { x64: 'arm64_x64', arm64: 'arm64' },
};

export function compilerArguments(source, object, output, resources = []) {
  return [
    '/nologo',
    '/std:c++17',
    '/EHsc',
    '/W4',
    '/WX',
    '/O2',
    '/MT',
    '/DUNICODE',
    '/D_UNICODE',
    source,
    ...resources,
    '/Fo' + object,
    '/Fe' + output,
    '/link',
    '/SUBSYSTEM:WINDOWS',
    '/DYNAMICBASE',
    '/NXCOMPAT',
    '/guard:cf',
    // Resolve load-time imports from System32 only (LOAD_LIBRARY_SEARCH_SYSTEM32).
    '/DEPENDENTLOADFLAG:0x800',
    ...LIBS.map((lib) => lib + '.lib'),
    ...DELAY_LOAD_DLLS.map((dll) => `/DELAYLOAD:${dll}`),
  ];
}

function quote(value) {
  if (/["\r\n]/.test(value)) throw new Error('Unsupported character in build argument: ' + value);
  return /[\s&()^|<>]/.test(value) ? '"' + value + '"' : value;
}

function vcvarsPath() {
  const vswhere = path.join(
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    'Microsoft Visual Studio',
    'Installer',
    'vswhere.exe',
  );
  if (!existsSync(vswhere))
    throw new Error(
      'vswhere.exe not found; install Visual Studio Build Tools with the C++ workload',
    );
  const found = spawnSync(
    vswhere,
    [
      '-latest',
      '-products',
      '*',
      '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property',
      'installationPath',
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const root = found.stdout?.trim().split(/\r?\n/)[0];
  const vcvars = root && path.join(root, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat');
  if (!vcvars || !existsSync(vcvars)) throw new Error('MSVC C++ build tools not found by vswhere');
  return vcvars;
}

export function build({ arch, output }) {
  if (process.platform !== 'win32') throw new Error('ShadowDesktopHost builds on Windows only');
  const hostArch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const vcvarsArch = VCVARS_ARCH[hostArch][arch];
  if (!vcvarsArch) throw new Error('Unsupported --arch: ' + arch);
  const source = fileURLToPath(new URL('./ShadowDesktopHost.cpp', import.meta.url));
  const resource = fileURLToPath(new URL('./ShadowDesktopHost.rc', import.meta.url));
  const target = path.resolve(output);
  mkdirSync(path.dirname(target), { recursive: true });
  const work = mkdtempSync(path.join(tmpdir(), 'shadow-desktop-host-'));
  try {
    const compiled = path.join(work, 'ShadowDesktopHost.res');
    const rc = ['/nologo', '/fo', compiled, resource].map(quote).join(' ');
    const cl = compilerArguments(source, path.join(work, 'ShadowDesktopHost.obj'), target, [
      compiled,
    ])
      .map(quote)
      .join(' ');
    const script =
      'call ' + quote(vcvarsPath()) + ' ' + vcvarsArch + ' >nul && rc ' + rc + ' && cl ' + cl;
    const result = spawnSync(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', '"' + script + '"'],
      {
        cwd: work,
        encoding: 'utf8',
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        'rc.exe or cl.exe failed (' +
          (result.status ?? 'spawn') +
          '):\n' +
          (result.stdout ?? '') +
          (result.stderr ?? '') +
          (result.error?.message ?? ''),
      );
    }
    if (!existsSync(target)) throw new Error('cl.exe produced no output');
    return target;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { arch: { type: 'string' }, output: { type: 'string' } },
  });
  if (!values.arch || !values.output) {
    console.error('Usage: node build.mjs --arch <x64|arm64> --output <file.exe>');
    process.exit(2);
  }
  console.log(build({ arch: values.arch, output: values.output }));
}
