# 手机 SSH 优先连接实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]`.

**Goal:** 手机先加 SSH，经隧道由服务器助手启动后端并完成 Noise 配对；保留手机设备权限。

**Architecture:** 桌面端在 `~/.antumi/bin` 安装固定助手；手机 SSH 原生模块新增 exec 通道调用 status/start/pair；pair 命令打印配对 URI 并起一个脱离 SSH 的 pair-confirm 进程，手机用现有 `connectMobile` 在隧道上完成配对。

**Tech Stack:** TypeScript、Kotlin/JSch、Node 24（助手）、Vitest、JUnit/MINA。

**Spec:** `docs/superpowers/specs/2026-12-05-mobile-ssh-first-design.md`

## Global Constraints

- 手机仍是 mobile device：不改 `MOBILE_METHODS`、Noise、权限/撤销。
- core token 不离开服务器；助手只接受 status / start / pair（以及内部 pair-confirm）。
- 助手不安装、不 tidy、不启动第二个 core。
- 服务器完全干净时仍需电脑端首次安装。
- 每个任务结束跑相关测试并提交。

---

### Task 1: Desktop phone helper and install

**Files:**
- Create `packages/desktop/src/main/linux-backend/assets/antumi-phone.mjs`
- Create `packages/desktop/src/main/linux-backend/assets/antumi-phone.sh`
- Create `packages/desktop/src/main/linux-backend/phone-helper.ts`
- Create `packages/desktop/src/main/raw.d.ts`
- Modify `packages/desktop/src/main/linux-backend/linux-backend.ts`
- Test `packages/desktop/src/main/linux-backend/phone-helper.test.ts`

- [ ] Write helper as above: status/start/pair/pair-confirm, JSON lines, Node built-ins only, detached launcher.
- [ ] `phone-helper.ts`: export `PHONE_HELPER_MJS`/`PHONE_HELPER_SH` (raw imports) and `installPhoneHelper(target, place)` writing `~/.antumi/bin` atomically (temp + mv, 0700), skipped when content unchanged.
- [ ] `ensureLinuxBackend`: after install succeeded, call `installPhoneHelper`; a failed helper install reports `{kind:'install', detail}`.
- [ ] Tests: fake `LinuxTarget` records `run` commands/input; first install writes both, second unchanged does not; `prepare` failure doesn't write.
- [ ] Run `pnpm vitest run packages/desktop/src/main/linux-backend/phone-helper.test.ts` and typecheck.
- [ ] Commit `feat(desktop): install a phone helper on remote backends`.

### Task 2: Native SSH exec

**Files:**
- Modify `packages/mobile/modules/antumi-ssh/android/src/main/java/app/antumi/ssh/SshTunnels.kt`
- Modify `.../AntumiSshModule.kt`
- Modify `packages/mobile/src/ssh.ts`
- Test `.../android/src/test/java/app/antumi/ssh/SshTunnelsTest.kt`

- [ ] Add `runHelper(id, command, access, timeoutMs)` to the tunnel registry: `ChannelExec` on the tunnel's target session, stdout/stderr captured, fixed command `~/.antumi/bin/antumi-phone <status|start|pair> [--access]`, timeout, exit code.
- [ ] Module `AsyncFunction("runHelper")` returns `{stdout,stderr,code}`; JS `runSshHelper(tunnelId, command, access)` unwraps.
- [ ] Test: MINA server with a command factory returning JSON for `antumi-phone status`; assert stdout/exit; unknown command rejected; timeout.
- [ ] JVM native tests + mobile typecheck.
- [ ] Commit `feat(mobile): run the phone helper over SSH`.

### Task 3: SSH-first pairing

**Files:**
- Modify `packages/mobile/src/session.ts` (pair via SSH, Computer record with ssh)
- Create `packages/mobile/src/screens/SshPairScreen.tsx`
- Modify `packages/mobile/src/navigation.ts`, `App.tsx`, `ComputersScreen.tsx`, `i18n.ts`
- Reuse/export form pieces from `SshScreen.tsx` or extract `components/ssh-form.tsx`
- Test `packages/mobile/src/ssh-pairing.test.ts` (pure helper event/URI parsing + failure cleanup)

- [ ] `pairOverSsh(config, access)` in session: open tunnel → `runSshHelper('pair')` → parse `pairing` event → `decodePairingCode` → `connectMobile({urls:[tunnelUrl], mode:'pair', ...})` → store Computer (with `ssh: config`) and go online; close tunnel on failure.
- [ ] `ComputersScreen` entry "通过 SSH 添加电脑"; `SshPairScreen` form (host/port/user/key/password/jump/gateway port/access) with connect button and progress/error; reuse SshScreen field components.
- [ ] i18n strings; routes.
- [ ] Tests for event parsing, invalid/expired URI, failure closes tunnel, success stores ssh.
- [ ] Typecheck + mobile tests.
- [ ] Commit `feat(mobile): add and pair a computer over SSH`.

### Task 4: Auto-start on reconnect

**Files:**
- Modify `packages/mobile/src/ssh-connection.ts`, `session.ts`
- Test `packages/mobile/src/ssh-connection.test.ts`

- [ ] On an SSH-only attempt, run `start` once before/after the first tunnel connection failure, then retry once; show "正在启动服务器上的 Antumi…" state. Never start twice in a row.
- [ ] Tests: start called once on failure, retry succeeds, no start when not SSH.
- [ ] Commit `feat(mobile): start the backend over SSH when it is down`.

### Task 5: Docs, changelog, builds, PR

- [ ] `docs/MOBILE.md` new flow; `CHANGELOG.md` line.
- [ ] `pnpm typecheck && pnpm test`; Android export; build a test APK.
- [ ] If possible, build a desktop app with the helper and install it on the test server (or provide a one-off helper install script).
- [ ] Draft PR referencing #201 only if/when allowed; otherwise leave branch and report.
