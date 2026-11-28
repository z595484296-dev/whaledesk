import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * 鲸盘（WhaleDesk）Vite 构建配置
 * 采用独立端口 5188，避免与其他本地开发服务端口冲突
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5188,
    strictPort: false,
    host: '127.0.0.1',
  },
});
