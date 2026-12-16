const fs = require("node:fs");
const path = require("node:path");
const gui = path.resolve(__dirname, "../../surfaces/gui");
const modules = path.join(gui, "node_modules");
const esbuild = require(path.join(modules, "esbuild"));

// Only this preview needs the shorter cuts from Teal Mimi's long idle sequence.
// Reuse the desktop poses and timing without exposing review controls in the app.
const previewAssets = {
  name: "preview-assets",
  setup(build) {
    // The shared geometry module also imports Classic's separate PNG strips.
    // Classic has its own HTML, so only its visitor WebPs belong in this file.
    build.onLoad({ filter: /mimi-pet[\\/]mimi-.*\.png$/ }, () => ({
      loader: "js", contents: "export default null;",
    }));
    build.onLoad({ filter: /TealMimiSprite\.tsx$/ }, ({ path: file }) => ({
      loader: "tsx",
      contents: fs.readFileSync(file, "utf8") + `
        export { atlas, HEIGHT, WIDTH };
        export const cuts = {
          follow, listen, scamper, nap: ANIMATIONS.nap, idle: blink,
          working: ANIMATIONS.sleep, alert: ANIMATIONS.alert, done: ANIMATIONS.wake,
        };
      `,
    }));
  },
};

async function buildPreview(filename) {
  const { outputFiles } = await esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: ["studio.jsx"],
    nodePaths: [modules],
    bundle: true,
    write: false,
    outfile: "studio.js",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".webp": "dataurl", ".png": "dataurl", ".woff2": "dataurl" },
    plugins: [previewAssets],
    legalComments: "inline",
    minify: true,
  });
  const script = outputFiles.find(file => file.path.endsWith(".js")).text;
  const css = outputFiles.find(file => file.path.endsWith(".css")).text;
  const license = fs.readFileSync(path.join(__dirname, "OFL-PublicSans.txt"), "utf8");
  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>MimiWork</title>
<style>${css}</style></head>
<body><div id="root"></div>
<script type="text/plain">${license}</script>
<script>${script.replace(/<\/script/gi, "<\\/script")}</script>
</body></html>\n`;
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, html);
  console.log(`Wrote ${filename} (${(Buffer.byteLength(html) / 1e6).toFixed(2)} MB)`);
}

buildPreview(path.resolve(process.argv[2] || "MimiWork.html")).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
