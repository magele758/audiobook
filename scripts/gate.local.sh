# 项目门禁（自有层）。技术栈 Node(npm)，Node ≥ 22。
# 仓库原有入口是 npm run ci：单测 test/*.test.js，再加 scripts/regression.mjs。
# 回归脚本只允许访问本机；scripts/gate.mjs 会拒绝其中的非本机 URL。

run_unit() {
  node_install
  echo "  \$ npm run ci"
  npm run ci
}

# bash 5.2 + set -u：UTF-8 下 $var 紧贴全角括号会报「未绑定的变量」。
# scripts/gate.sh 是继承层，不改；这里用 ${var} 覆盖 stack_step。
stack_step() {
  local s d ran=0
  for s in $GATE_STACKS; do
    type "${s}_$1" >/dev/null 2>&1 || continue
    for d in $(stack_dirs "$s"); do
      echo "  · ${s}（${d}）"
      (cd "$d" && "${s}_$1")
      ran=1
    done
  done
  if [ "$ran" = 0 ]; then
    echo "  ⚠ 没有技术栈提供 ${1}（识别到：${GATE_STACKS:-无}；在 scripts/gate.local.sh 中配置）"
  fi
  return 0
}
