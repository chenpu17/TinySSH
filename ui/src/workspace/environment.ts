// 只认用户显式添加的标签，主机名称、IP、远端标题不参与环境判断。
export function environmentTag(tags: readonly string[] = []) {
  const names = tags.map(tag => tag.trim().toLowerCase());
  if (names.some(name => ["prod", "production", "生产", "生产环境"].includes(name))) return "prod";
  if (names.some(name => ["stage", "staging", "预发", "预发布"].includes(name))) return "stage";
}
