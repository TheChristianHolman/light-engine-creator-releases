// Without an Apple Developer account the Mac build cannot be notarised. It still has to carry
// an ad hoc signature or Apple silicon Macs refuse to run it at all.
const { execFileSync } = require("node:child_process");
const path = require("node:path");
exports.default = async function (ctx) {
  if (ctx.electronPlatformName !== "darwin") return;
  // a universal build packs each chip separately first: sign only the merged app, or the merge fails
  if (/-temp$/.test(ctx.appOutDir)) return;
  const appPath = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`);
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], { stdio: "inherit" });
};
