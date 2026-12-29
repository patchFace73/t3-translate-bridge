# 项目专属验收配置与构建扩展点（由 scripts/verify.sh 自动加载并执行跨提交防私改审计）
# 好处：通用门禁引擎 scripts/verify.sh 保持零项目耦合，未来可随时从 0_template 直接覆盖升级。

# 1. 项目迁移与验收测试目录（无数据库迁移设 ()；tests/ 含全套单元、ASAR 往返与 React 19 UI 黑盒回归）
MIGRATION_DIRS=()
E2E_DIRS=("tests")

# 2. 核心文档双水位线配额表 [软告警线 | 当前批准上限]
# --- [DOC_BUDGET_TABLE: 未获用户弹窗审批严禁上调或删除下方 7 项；获批上调必须在同行末尾新增 # approved YYYY-MM-DD: 原因] ---
check_doc_budget "AGENTS.md"       60  80  "仅留极简路由与红线；多雷区大项目可申请 +30 行"
check_doc_budget "docs/HANDOFF.md" 60  80  "必须先擦除历史轮次流水账；多端架构说明可申请 +30 行"
check_doc_budget "docs/PRD.md"     75  100 "技术细节挪至 docs/SPEC.md；多子产品边界可申请 +40 行"
check_doc_budget "DESIGN.md"       170 220 "仅维护核心视觉 Token 与状态约束；多端视觉可申请 +80 行"
check_doc_budget "docs/PLAN.md"    130 160 "单槽临时施工图，封版重置；大矩阵放不下可申请临时扩容"
check_doc_budget "docs/RUNBOOK.md" 130 160 "严禁追加发布过程日志；多服务/硬件烧录规程复杂可申请 +80 行"
check_doc_budget "docs/SPEC.md"    250 320 "废弃字段直接删；超大项目可申请拆 docs/specs/<模块>.md 或单文件 +100 行"

# 3. 可控门禁豁免表（默认全空；撞门禁确有合理需求时，须先弹卡片获用户批准，再在此登记并附 # approved YYYY-MM-DD: 原因）
# --- [GATE_EXCEPTION_TABLE: 支持 "path" | "e2e_skip" | "e2e_prune" | "migration_edit" | "secret_fixture"] ---
# 示例: allow_exception "path" "docs/USER_GUIDE.md" # approved 2026-12-28: 对外开源用户手册

# 4. 项目真实构建、单测与黑盒验收命令
# ⚠️ POSIX Bash set -e 铁律：每条必跑校验命令必须【独占一行】！严禁在同一函数内写 `cmd1 && cmd2` 后接其他语句！

project_quick() {
  npm run build
  npm run verify
  # 保留顶层全部单测及 ASAR、UI 回归，便携包 E2E 在打包后执行。
  node --test tests/*.test.mjs
}

project_full() {
  npm run pack
  test -f dist/t3-translate-bridge-native/patch-t3code.mjs
  test -f dist/t3-translate-bridge-native/install.cmd
  test -f dist/t3-translate-bridge-native/uninstall.cmd
  test -f dist/t3-translate-bridge-native/native/main-hook.cjs
  test -f dist/t3-translate-bridge-native/native/server.cjs
  test -f dist/t3-translate-bridge-native/native/renderer-bundle.js
  test -s dist/t3-translate-bridge-native/README.txt
  node --test tests/e2e/*.test.mjs
  ls -la dist/native dist/t3-translate-bridge-native dist/t3-translate-bridge-native/native > artifacts/verify/dist-manifest.txt
}
