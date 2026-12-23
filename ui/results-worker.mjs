import { parseLog } from './results.mjs'

self.onmessage=({data:{text,source}})=>{
  try { self.postMessage({result:parseLog(text,source)}) }
  catch (e) { self.postMessage({error:e.message || '无法解析日志'}) }
}
