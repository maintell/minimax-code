// Strings under `apps/electron/**` that are exempt from the internal-source
// pattern in `check:source`, declared once and reviewed individually.
//
// Rationale: the desktop client is distributed publicly, and the recovered
// tree is byte-identical to what that public installation ships. The entries
// below are inert strings that the shipped artifacts legitimately embed:
//
// - `*.xaminim.com` hosts: test/pre environment endpoints that the shipped
//   binaries, bundles and test-install helpers carry; they are dormant in the
//   production lanes.
// - `/Users/minimax/`: absolute build-machine paths embedded in prebuilt
//   artifacts (wasm assemblies, minified bundles) that cannot be rewritten
//   without changing the shipped bytes.
// - the first-party thrift-generated package names (`@mavis` scope) and the Go
//   module path of the shipped thrift AST helper. The desktop runtime requires
//   these packages by name.
//
// Every entry is (file, exact matched string). A new string in a listed file
// still fails the check; nothing else is exempted.
export const publishedClientExceptions = {
  "apps/electron/main/config/constants.ts":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com"],
  "apps/electron/main/ipc/storage.ipc.ts":
    ["mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com"],
  "apps/electron/main/modules/cors/index.ts":
    ["account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com", "chat-pre.xaminim.com", "hiloai-test.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/main/modules/deeplink/index.ts":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/main/modules/oss/index.ts": ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/main/modules/remote-control-bridge/ipc.ts": ["@mavis/thrift-gen"],
  "apps/electron/main/modules/ssh-runtime/cli-install-target.ts": ["npmmirror.xaminim.com"],
  "apps/electron/main/modules/ssh-runtime/shared-global-events.ts": ["@mavis/thrift-gen"],
  "apps/electron/out/_next/static/chunks/10993-876e87463c9b56a9.js":
    ["matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/10993-bf554058a892b305.js":
    ["matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/16323.00b70e0356bf9ac8.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/16323.2b84c62e63af75c3.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/16323.378ff3bdf54569a2.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/16323.3b1512c16e394cb3.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/16323.9ab5679d6aeeca39.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/16323.bcd687221e222e2b.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/16323.e75ea5a1ebcf1c6e.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/16323.f3753b1a94509daf.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/17454.3aa34571d9256a06.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/17454.5efa1a444d1b72b5.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/17454.6adf547ea8aedb9b.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/17454.895a69cc8c6c1ac5.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/17454.d6c7984717b14409.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/17454.e5041f4b5a2b817e.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/21518.addda8ce739a63bc.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/21518.b7da22cfa3178630.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/27916.aebca05ee8954d2d.js": ["gitlab.xaminim.com"],
  "apps/electron/out/_next/static/chunks/27916.e0f072d7ae8e4eea.js": ["gitlab.xaminim.com"],
  "apps/electron/out/_next/static/chunks/36004-7f61598849b13020.js":
    ["matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/36634.560bcbe0b7c7c241.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/38272-afa3fc97f48c35b7.js":
    ["matrix-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-overseas-pre.xaminim.com"],
  "apps/electron/out/_next/static/chunks/38272-efafe8152ef3c367.js":
    ["matrix-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-overseas-pre.xaminim.com"],
  "apps/electron/out/_next/static/chunks/39095.651ad111dfafaa01.js": ["gitlab.xaminim.com"],
  "apps/electron/out/_next/static/chunks/46665.751f6404ea448c16.js": ["gitlab.xaminim.com", "weaver/idl"],
  "apps/electron/out/_next/static/chunks/48899.5b101aeba3e27e2b.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/51656.3d1ab25d80a4e9bd.js":
    ["lark-auth-vela-bench.xaminim.com", "platform-api.xaminim.com"],
  "apps/electron/out/_next/static/chunks/51656.8053e42f400212f8.js":
    ["platform-api.xaminim.com", "lark-auth-vela-bench.xaminim.com"],
  "apps/electron/out/_next/static/chunks/52921-2636685405697f6c.js":
    ["matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/53243.006e1384ad629a65.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/53243.20017a728e04fc67.js":
    ["account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/53243.28e9fe67bbcc7f70.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/53243.8e95c8a4d5963dbe.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/53243.a0509cb91a49c9eb.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/53243.a8bd0a081bddd34c.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/53243.b639dbc7dd250d8d.js":
    ["account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/53243.fb0de21bf19ca8a6.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/55789-01ce565aa243dcb9.js":
    ["matrix-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-overseas-pre.xaminim.com"],
  "apps/electron/out/_next/static/chunks/55974.0a58f438076e39c2.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/55974.41dd822bd3342f72.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/56300.e451478df3f518b1.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/5854.ce53be7c1d6ea71a.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/6042-ba95f31dd1bda65b.js":
    ["matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/63493-07fe1e3822c44580.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/63493-1e9a453fd07c230f.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/63493-38650d2f9bc72874.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/63493-82c994d91496a501.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/64741-157aaacd259b5543.js":
    ["account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/64741-1618543f7fee5c7e.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/64741-477cfebee92a5611.js":
    ["account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/64741-6e4e3dc685c39697.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/64741-b2ebc82510ad6cf4.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/66156-2a28e51bd4f83c5d.js": ["platform-pay-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/6907-897cd804a7d0ddf9.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-pay-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/6907-ba9cdd81d9279d0d.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-pay-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/69780-2819eb331bb0e266.js":
    ["platform-pay-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/69780-b6557e4c7a99ff60.js":
    ["platform-pay-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/70323.31a229fea0819394.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/70323.ac6517e92179a16f.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/75406.21fa72dd325b1761.js": ["gitlab.xaminim.com"],
  "apps/electron/out/_next/static/chunks/8101-f1c106904d029454.js":
    ["matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/8220.240ed152a78076d9.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/82739-11758db1ea90f6ef.js":
    ["matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/87203-81d680cfc3a7350b.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/87203-a053d17d01e544bb.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/87373-0b4bc572f26b9788.js": ["platform-pay-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/87373-0e7de7404574b105.js": ["platform-pay-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/87373-3cfcf00462a26b37.js": ["platform-pay-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/87373-8b6a367b0320cfe8.js": ["platform-pay-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/87373-9f9837c2c4a29b78.js": ["platform-pay-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/87373-bbccaf6f8109bbce.js": ["platform-pay-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/92842.22f07a80b42291fb.js": ["gitlab.xaminim.com", "weaver/idl"],
  "apps/electron/out/_next/static/chunks/92842.24a4c0c04f79425b.js": ["gitlab.xaminim.com", "weaver/idl"],
  "apps/electron/out/_next/static/chunks/94272.319ef6a476de4a1a.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/94272.333d2de91444e0c1.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/94272.50f8d893eb7d0f4e.js":
    ["matrix-overseas-test.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/97793.c98b1351e067709b.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/97829.01ed2a66cefc0f38.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/aad4249a.51c068675f46421b.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/aad4249a.e71ebe51b951839d.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/aad4249a.f146f73aa8db05d0.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/app/(pages)/(mavis)/archon/page-05ec59f75f1eb4e3.js":
    ["matrix-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-overseas-pre.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/(mavis)/archon/page-12af9aa35182233f.js":
    ["matrix-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-overseas-pre.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/(mavis)/archon/page-22c49e3da68ccf18.js":
    ["matrix-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-overseas-pre.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/(mavis)/archon/page-6986a0315fadcda6.js":
    ["matrix-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-overseas-pre.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/(mavis)/archon/page-6f0f6996640a8c47.js":
    ["matrix-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-overseas-pre.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/(mavis)/archon/page-d3dc639b6e398e8a.js":
    ["matrix-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-overseas-pre.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/(mavis)/layout-f22f451fda70ee79.js":
    ["matrix-pre.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-test.xaminim.com", "matrix-overseas-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-04376d418f9b218d.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-0975de6f377979f9.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-1d7f441be15ca65f.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-1e8811abe79f82d0.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-20ea955f70f8968b.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-2b2b659913245787.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-54cb21c3ae077783.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-57c13e0a89633cf8.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-8ad208602668ea98.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-aa82178986db1bfb.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/(pages)/login/page-de58ec07bc3219b3.js":
    ["account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/error-077e712585256840.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/error-0b74e55e149e6d55.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/error-22252d52b44850d4.js":
    ["account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/error-6165d7c2fb1240d0.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/error-63308c1e63bbac15.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/error-b4b58eb8708d7237.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/error-d04ed82fcbbc54c5.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/error-d052c3fa8ccd1d4d.js":
    ["matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/app/error-e1794c84164025d3.js":
    ["account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com", "mmx-pre.xaminim.com", "mmx-test.xaminim.com", "open-platform-for-online-test.xaminim.com", "openplatform-test.xaminim.com", "platform-pre.xaminim.com", "platform-test.xaminim.com", "platform-us-pre.xaminim.com", "platform-us-test.xaminim.com"],
  "apps/electron/out/_next/static/chunks/pptx-media-decoder.6797f81c64877811.js": ["/Users/minimax/"],
  "apps/electron/out/_next/static/chunks/pptx-media-decoder.71353c53ca79c243.js": ["/Users/minimax/"],
  "apps/electron/package.json": ["@mavis/thrift-gen"],
  "apps/electron/pnpm-lock.yaml": ["@mavis/thrift-gen"],
  "apps/electron/resources/abe-broker/win32-x64/MiniMax Code.exe": ["gitlab.xaminim.com"],
  "apps/electron/resources/install-mcode-test.sh": ["npmmirror.xaminim.com"],
  "apps/electron/resources/mcode-tools/cli.mjs":
    ["account-overseas-pre.xaminim.com", "account-overseas-test.xaminim.com", "account-pre.xaminim.com", "account-test.xaminim.com", "matrix-overseas-pre.xaminim.com", "matrix-overseas-test.xaminim.com", "matrix-pre.xaminim.com", "matrix-test.xaminim.com"],
  "apps/electron/resources/pptx-core/r/_framework/dotnet.native.afikkofx3k.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/dotnet.native.q1bp8lh4u4.js": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/dotnet.native.qofq4jdt6u.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.5nxxdr4wyi.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.6wn83uqyzc.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.9ul7jt5r9t.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.dnv1tl56tv.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.ejbls7btv3.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.gxtuzq08i4.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.gy1nfryl4l.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.hqtbpm89y3.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.nkp39sof0u.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.tedze088wg.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.v52zlxx2gv.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.2tg92986f1.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.3lzmgpdifh.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.73xzi6k66x.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.aq5yum6y91.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.eoaoq7qnoj.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.m7r8hpvrpn.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.o1xlbocroo.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.oiuwgy7wpu.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.siddcyng2p.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.w6x5ya3sic.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.w8gugsmo6m.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.Wasm.x953i5rub8.wasm":
    ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.Importer.x7fd740dqx.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.059wxg4s09.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.3wkxx8bd38.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.8jyzs1jwsj.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.8xe1nx8h4u.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.bsu3g5hatd.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.d0uyzqg6c1.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.kzxihiji8t.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.rjfe75ub90.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.szxihpxf0g.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.vpwzczwafy.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.xnx12h0re9.wasm": ["/Users/minimax/"],
  "apps/electron/resources/pptx-core/r/_framework/Mavis.Pptx.SafeOpc.zqtyoqiohq.wasm": ["/Users/minimax/"],
  "apps/electron/resources/session-transfer/win32-x64/mavis-session-transfer-client.exe":
    ["gitlab.xaminim.com"],
  "apps/electron/vendor/@mavis/local-runtime-v2/package.json": ["@mavis/thrift-gen"],
  "apps/electron/vendor/@mavis/shared/package.json": ["@mavis/thrift-gen"],
  "apps/electron/vendor/@mavis/thrift-gen-client/package.json": ["@mavis/thrift-gen"],
  "apps/electron/vendor/@mavis/thrift-gen/native/thrift-ast/main.go": ["weaver/idl"],
  "apps/electron/vendor/@mavis/thrift-gen/package.json": ["@mavis/thrift-gen"],
};
