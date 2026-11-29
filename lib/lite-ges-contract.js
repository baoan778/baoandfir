export const GES_CAPABILITIES = `火眼能力边界（以本机 ges-case-analysis/management Skill 与本次返回为准）：
1. /case/<实际路由>/ 是解析数据层：分类树、结构化 data.csv/chat.txt、系统/用户/应用/网络/日志等解析结果，部分内容已解密。先 ls 本检材 parsedRoot 看分类和记录数，再定向 read/grep；不能把“挂载树只有目录”当作“没有解析数据”。read 的 Goldeneyes:// 溯源基址+正文行号可用于答案依据。
2. /evidence_mounts/eid-<已校验eid>/ 是该镜像的文件/分区视图，可 ls/read/regex grep/glob/copy；本机 mountPoint 是同一来源的文件系统别名。copy 到本案 artifacts 后可交给 SQLite/日志/注册表等本地工具，数据库同时保留 WAL/SHM。路径均从返回值取得，不猜 eid/分区名。
3. /case/ 支持 keyword（默认）和有界 regex，挂载视图只支持 regex。分页使用 offset/limit/next_offset；零命中、分页未完、解析未完、index_state 非 current 或 index_coverage 非 covered，不能证明不存在。索引构建和解密任务须按实际 Skill、状态和用户已给密钥执行，不承诺任意格式均能解密。
4. 火眼静态解析不能自动恢复已丢失的运行时 FIFO/tmpfs/内存密钥，也不等于服务器已经启动。出现这些线索就 prepare emulation + dfir_emulate preflight；BootMagix 在派生 VM 中恢复运行态，Hook/服务验证另需实际执行。
5. 解析分类不覆盖某题时可并行使用本案 WSL 只读挂载和本地工具，但 fallback 必须写出已查的分类/数据、实际限制及题号。不得只列根目录就断言商业解析不足；解析路径身份未绑定要报告映射缺口。`;

export function virtualPath(path) {
  return /^\/(?:case|evidence_mounts)(?:\/|$)/.test(String(path || ''));
}
export function cleanGesPath(path) {
  // Some installed CLI versions place a display-only count suffix in entries.path.
  // Do not strip arbitrary parentheses from actual evidence filenames.
  const text=String(path || '');
  return virtualPath(text)?text.replace(/\s{2,}\(\d+项(?:,\s*共\d+条)?\)(?=\/|$)/g,'').replace(/\/{2,}/g,'/'):text;
}
export function cleanGesEntries(data){
  for(const key of ['entries','matches'])if(Array.isArray(data?.[key]))data[key]=data[key].map(row=>row && typeof row.path==='string'?{...row,path:cleanGesPath(row.path),...(cleanGesPath(row.path)!==row.path?{displayPath:row.path}:{})}:row);
  return data;
}
export function sourceQueryCoverage(source, command, path, result, artifactPath) {
  const root=String(source.parsedRoot || '').replace(/\/$/,'');
  const normalized=String(path).replace(/\/$/,'');
  const parsed=root && (normalized===root || normalized.startsWith(root+'/'));
  const substantive=parsed && (command==='read' || command==='copy' || command==='grep' || command==='glob' || command==='ls' && normalized!==root);
  const row={command,path,ok:result.ok===true,artifactPath,parsed:Boolean(parsed),substantive:Boolean(substantive),at:new Date().toISOString()};
  source.coverageQueries=[...(source.coverageQueries || []),row].slice(-30);
  return row;
}
export function validateFallbackCoverage(source) {
  if(!source.ready)return;
  if(source.parsedRoot && !(source.coverageQueries || []).some(q=>q.parsed && q.substantive))throw new Error('不能仅列挂载/解析根目录就 fallback：先 query 本检材某个实际解析分类的数据，或定向 grep/glob；失败回执也须保留。');
  if(!source.parsedRoot && !source.parsedMappingArtifact)throw new Error('解析身份映射尚未核查：先 inspect；不能将未知映射说成无解析数据');
  if(!source.queryCount && !source.parsedUnavailable)throw new Error('FireEye is ready: query its verified parsed/mounted data before fallback');
}
