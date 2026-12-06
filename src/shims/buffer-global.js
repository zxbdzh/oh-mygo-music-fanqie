// 让 vendor 代码里裸用的 Buffer 变成显式导入，不依赖运行时全局。
export { Buffer } from 'buffer';
