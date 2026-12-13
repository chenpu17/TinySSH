// 只切分排好序的文件列表，单文件内的上下文和运行顺序保持不变。
function selectShard(files, value) {
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(value)) throw Error("测试分组格式应为序号/总数");
  const [index, count] = value.split("/").map(Number);
  if (index > count || count > files.length) throw Error("分组超出测试文件范围");
  return files.filter((_, i) => i % count === index - 1);
}

module.exports = { selectShard };
