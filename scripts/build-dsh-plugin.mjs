/**
 * 构建鲸盘（WhaleDesk）原生 DeepSeek Harness 双端插件包：
 * 1. lib/host.js   —— Node ESM Host 插件（/whaledesk-api + 5 个 whaledesk_* 原生工具 + systemPrompt 读屏注入）
 * 2. lib/client.js —— 浏览器/Electron 惰性 CJS 客户端包（window.__ModuleLoader__.load 格式 + Shadow DOM 专属零污染样式）
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const libDir = resolve(rootDir, 'lib');
const tmpClientDir = resolve(libDir, '.client-tmp');

const PLUGIN_ID = '@local/dsh-whaledesk';

/** 与官方 @deepseek-ai/dsh-client-web/src/platform.ts 保持逐字一致的共享平台模块表 */
const PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-web-react',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-attachment',
  '@deepseek-ai/dsh-client-schema-form',
];

/**
 * 将 Tailwind v4 产出的 CSS 适配为 Shadow DOM 100% 自包含样式：
 * 1. 把 :root 替换为 :host，确保所有主题变量作用域完全锁在 ShadowRoot 内部；
 * 2. 把 @property --tw-xxx { initial-value: YYY } 转换为 :host, *, *::before, *::after 初始变量声明，
 *    既保证 Shadow DOM 内渐变/阴影/ring/transform 100% 正常工作，又绝不向宿主 document 注入任何全局规则！
 */
function transformCssForShadowDom(rawCss) {
  const initialVars = [];
  const withoutAtProperty = rawCss.replace(
    /@property\s+(--[A-Za-z0-9_-]+)\s*\{([^}]*)\}/g,
    (_full, varName, body) => {
      const m = body.match(/initial-value\s*:\s*([^;]+)/);
      if (m && m[1]) {
        initialVars.push(`${varName}:${m[1].trim()};`);
      }
      return '';
    },
  );

  const scoped = withoutAtProperty.replace(/:root\b/g, ':host');
  const fallbackBlock =
    initialVars.length > 0
      ? `:host, *, *::before, *::after { ${initialVars.join(' ')} }\n`
      : '';

  return `${fallbackBlock}${scoped}`;
}

async function buildHost() {
  console.log('[whaledesk] 构建 Host 插件 -> lib/host.js ...');
  await build({
    root: rootDir,
    configFile: false,
    logLevel: 'warn',
    ssr: { noExternal: true },
    build: {
      outDir: libDir,
      emptyOutDir: false,
      sourcemap: false,
      minify: false,
      ssr: true,
      lib: {
        entry: resolve(rootDir, 'src/plugin/host.ts'),
        formats: ['es'],
        fileName: () => 'host.js',
      },
      rollupOptions: {
        external: (id) => id.startsWith('node:'),
      },
    },
  });
}

async function buildClient() {
  console.log('[whaledesk] 构建 Client 插件 -> lib/client.js ...');
  await rm(tmpClientDir, { recursive: true, force: true });

  await build({
    root: rootDir,
    configFile: false,
    logLevel: 'warn',
    plugins: [react(), tailwindcss(), {
      name: 'whaledesk-client-boundary',
      enforce: 'pre',
      resolveId(id) {
        if (/^(?:node:|hyparquet(?:-compressors)?(?:$|\/))/.test(id)) throw Error('客户端引入宿主依赖 '+id);
      },
      generateBundle(_options,bundle) {
        for(const chunk of Object.values(bundle)) if(chunk.type==='chunk' && Object.keys(chunk.modules).some(id=>/node_modules[\\/]hyparquet|__vite-browser-external/.test(id))) throw Error('客户端含平台专属模块');
      },
    }],
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      outDir: tmpClientDir,
      emptyOutDir: true,
      sourcemap: false,
      minify: true,
      cssCodeSplit: false,
      lib: {
        entry: resolve(rootDir, 'src/plugin/client.tsx'),
        formats: ['cjs'],
        fileName: () => 'client.cjs',
      },
      rollupOptions: {
        external: PLATFORM_MODULES,
      },
    },
  });

  const cjsCode = await readFile(resolve(tmpClientDir, 'client.cjs'), 'utf8');

  let rawCss = '';
  const files = await readdir(tmpClientDir);
  const cssFile = files.find((f) => f.endsWith('.css'));
  if (cssFile) {
    rawCss = await readFile(resolve(tmpClientDir, cssFile), 'utf8');
  }
  const shadowCss = transformCssForShadowDom(rawCss);

  // 纯度校验：确认所有 require(...) 均落在官方 PLATFORM_MODULES 集合内
  const allowedSet = new Set(PLATFORM_MODULES);
  const reqMatches = [...cjsCode.matchAll(/\brequire\((["'])([^"']+)\1\)/g)];
  const unknownDeps = new Set();
  for (const m of reqMatches) {
    if (!allowedSet.has(m[2])) unknownDeps.add(m[2]);
  }
  if (unknownDeps.size > 0) {
    throw new Error(
      `[whaledesk] 客户端 bundle 存在未列入 DeepSeek Harness 共享模块表的 require: ${[...unknownDeps].join(', ')}`,
    );
  }

  // 注意：绝不向 document.head 插入全局 <style>，CSS 通过局部常量仅注入鲸盘 ShadowRoot 内部！
  const wrappedClient = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(PLUGIN_ID)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var __WHALEDESK_SHADOW_CSS__ = ${JSON.stringify(shadowCss)};
${cjsCode}
    return module.exports;
  }
});
`;

  await mkdir(libDir, { recursive: true });
  await writeFile(resolve(libDir, 'client.js'), wrappedClient, 'utf8');
  await rm(tmpClientDir, { recursive: true, force: true });

  console.log(
    `[whaledesk] 构建完成！lib/client.js (${(Buffer.byteLength(wrappedClient) / 1024).toFixed(1)} KiB, Shadow DOM 隔离样式 ${(Buffer.byteLength(shadowCss) / 1024).toFixed(1)} KiB, document.head 零注入)`,
  );
}

await mkdir(libDir, { recursive: true });
await buildHost();
if (!process.argv.includes('--host-only')) await buildClient();
