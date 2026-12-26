/** @type {import('tailwindcss').Config} */
// 正式构建 Tailwind：只扫描自研 HTML/JS，跳过 echarts/xlsx/katex 等三方压缩库，
// 避免把发行包里的字符串当成候选类名而生成冗余样式。
// 构建命令见 backend/package.json 的 build:css；产物为 frontend/css/tailwind.css。
module.exports = {
  darkMode: 'class',
  content: [
    '../frontend/pages/**/*.html',
    '../frontend/js/api.js',
    '../frontend/js/answer-sheet.js',
    '../frontend/js/admin.js',
    '../frontend/js/markdown.js',
    '../frontend/js/problem-ide.js',
    '../frontend/js/ai-settings.js',
    '../frontend/js/exam-import.js',
    // 内置 Mod 的前端页面同样引用 /css/tailwind.css，一并纳入扫描
    '../mods/**/frontend/**/*.html',
    '../mods/**/frontend/**/*.js'
  ],
  theme: { extend: {} },
  plugins: []
};
