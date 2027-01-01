# Changelog

English release notes start with the version after 2026.12.1. Earlier versions, and changes not released yet, are in the [Chinese changelog](CHANGELOG.md).

## 2027.1.0 — 2027-01-01

### New features

- “Market → MCP servers” has a new “Discover” tab: pick common servers such as Yuque, Canva and GitHub by what you want to do, or search the official MCP Registry. The command, address and the keys it needs are filled in for you.
- You can connect your own agent: click “Add connector…” in “Settings → External agents” and enter a name and its ACP start command, or import a folder with a bridge program. Routines and read-only roles are not supported yet. (Thanks @Eleven-Elevens)
- Agents can join Discord: mention the bot in a channel or thread and it answers in a thread, or message it directly. Its notices follow the asker's language, English or Chinese. Add it under “Chat platforms” in the agent's settings.
- A chat platform connection can let everyone in the groups you list mention the bot and ask, without entering member IDs one by one. Direct messages still need each ID. (Thanks @Tong-bit-art)
- Agents and teams can use a picture you upload as their avatar: in “Choose avatar” and the team's badge menu, drag and zoom to crop it. Agents' pictures also show on phones (the phone app needs updating).
- When a conversation is open on a folder above several Git repositories, the agent can choose one or more of them for a board task. A single repository is used automatically; Codex and some others ask you first. (Thanks @Alisonispig, @lenville)
- A delegated conversation can be archived on its own once it is done: right-click it in the list and choose “Archive”. The main conversation and other delegations stay, and it can be restored from “Archived”.
- The sidebar's “Group and sort” has a new “Active first”: conversations and projects with an agent at work come first, then those waiting for you or with to-dos left. Off by default; your manual order is kept. (Thanks @sxgou)
- Kimi Code's 5-hour, weekly and monthly quotas show in the status bar and “Settings → Quota”. Doubao's balance now shows on Linux too. (Thanks @cckai70)
- From Lunar New Year's Eve to the Lantern Festival, the new conversation page has a red envelope to open, with a New Year letter inside. Chinese interface only.
- The Android app can hide the system's Back and Home buttons at the bottom of the screen: turn on “Auto-hide system navigation buttons” in “Me → Appearance”, and swipe up from the bottom edge to show them briefly. Off by default.
- On Android, “Me → About → Update download mirror” takes a prefix for faster downloads. The package is verified after downloading, and you can download straight from GitHub if the mirror fails. (Thanks @ifwlzs)
- Plugins can keep a process running in the background, to listen on a local port or watch a folder. You are told before installing, and its state and memory show in “Settings → Plugins”. At most 3 at a time; the plugin has to support this.
- Plugin pages can sit right after “Inbox” and show a count or an error on their sidebar entry, and a plugin's checks before an action can also cover team and delegated members. The plugin has to support this. (Thanks @Tong-bit-art)
- Task sources can renew an expired sign-in by themselves. When a status write-back lacks a number such as hours spent, you can fill it in from the task's write-back record and retry. The plugin has to support this.

### Improvements

- The sidebar's plugin market is now “Market”, with a storefront icon: browse plugins, install and manage skills, and add and test MCP servers in one place.
- The market's cards share one compact layout, and clicking one shows its details: a plugin's version and access, the command an MCP server runs and the keys it needs, or the skills included.
- When WorkBuddy or CodeBuddy runs out of quota or hits a rate limit with a reset time, the conversation moves to another account and goes on. With no other account, it waits for the reset and then continues.
- The main window remembers its position, size, and maximized or full-screen state for the next time you open it.
- The overview folds away its waiting and new-reply lanes when they are empty. To-dos list only what needs you from the last 3 days, with earlier ones folded at the bottom.
- The overview and worktree pages have clearer headers: each overview lane's count sits beside its name, and worktrees show the number and size of Antumi's and outside folders side by side.
- The routines list shows the next run time on its own, and expanding a routine shows its run timeline. Templates moved beside “New routine”; editing and marking all as read are in the more menu.
- When you pick page elements in the built-in browser you can write a comment on each and pick several in a row. They become cards above the message box instead of filling it.
- The agent menu in the message box shows the permission mode at the bottom, and you can switch it there.
- A task's “Team” panel shows the model, reasoning effort and speed each member will use next, and “Change model” now includes speed. After you edit the team's settings, one click applies them to the current task.
- The team and worktree pages, the browser panel and the conversation list menu link straight to their settings. The team page tells you when “Hand work to teams” is off.
- The quota card in the status bar can switch between “Used” and “Remaining”, groups quotas of the same model, and its bars follow your theme's colours.
- Agents note only what needs you as a to-do, such as using your account or device, making a decision or asking someone. What they can do themselves, and optional suggestions, stay in the reply.
- The letters on day 7, 30 and 100 each have their own stationery, and the year-end letter has a new one with sunrise over distant mountains.
- The background processes that give agents Antumi's tools use less memory, about 8 MB less each.
- Plugins can hand a conversation they opened to another agent, and send a message to a task's conversation so that the task goes on. The plugin has to support this.
- The desktop app starts faster and takes less memory and disk space. The chat, sidebar and message box stay smoother while an agent replies. (Thanks @QH4Ze)
- With many or very long changes, viewing them, switching files and writing comments under a line are smoother. (Thanks @QH4Ze)
- The card of a question waiting for your answer can be collapsed to one line, and what you filled in is still there when you expand it. (Thanks @ifwlzs)
- In the phone app (Android, iOS), a new conversation can use “Project → No project” to start in a folder of its own, also when the computer has no recent projects. (Thanks @ifwlzs)
- In the phone app (Android and HarmonyOS), links to local images in an agent's reply show a thumbnail below. Open it to zoom in or save it to your album. (Thanks @xuanxuanfeng)
- Knowledge base: before working on a task, agents look there for experience they can use and prefer what fits, instead of starting the discussion from scratch. (Thanks @sxgou)

### Fixes

- WorkBuddy accounts of the China site no longer drop out soon after a conversation starts. Existing China site accounts need to sign in once more in “Settings → Accounts”. Image and video generation now use the official command line's own features.
- A WorkBuddy account whose sign-in has ended no longer has its balance requested over and over. It resumes once you sign in again.
- Codex conversations can find and use Codex's own Computer Use to operate desktop apps, and the approval card names the app.
- Clicking a conversation link inside Antumi opens that conversation directly, without going through the browser first.
- A conversation with an account of its own goes on at that account's reset time when its quota runs out, no longer at the current account's.
- A comment you are writing on a file, chat or plan is no longer lost when you scroll, and its box no longer vanishes.
- Clicking a bare file name in a reply no longer says it cannot be found when the file is in another folder the reply mentions. Folder paths ending in `/` can be clicked too.
- The number on the “Browser” button no longer counts other conversations' tabs.
- Antigravity conversations now get a title automatically too.
- After Codex fails to verify its context, an ordinary conversation keeps its history and can go on. The last request is not sent again automatically. (Thanks @luffify)
- When Antumi's tools disconnect or stop responding in an Antigravity CLI conversation, they reconnect with your next message, keeping the conversation and its history. (Thanks @luffify)
- When an MCP tool gives no result or progress for 30 minutes, the conversation can go on, and the agent can collect the late result with a receipt instead of running it again. (Thanks @luffify)
- Installing DeepSeek Harness with the command in “Settings → External agents” no longer says the version cannot be found, and choosing PenguinHarness for a new conversation no longer says its models could not be read. (Thanks @shanghao1)
- With many worktrees, switching back to Antumi again and again no longer leaves a new conversation on “Starting”. After a restart, Codex no longer fails to send the first message on a custom provider without reasoning levels. (Thanks @woaijiaohaer)
- After the system clock is set back, a conversation's plan-only state and context usage no longer show those of an earlier stretch. (Thanks @aloasut)
- Continuing an old Pi conversation no longer fails to start when its session file is no longer valid. It goes on from a handoff of the chat history. (Thanks @daymanondev)
- Long questions from a delegated member no longer push the main conversation out of view. They scroll above the message box. (Thanks @xuanxuanfeng)
- Leaving a new conversation before sending and coming back no longer clears the project you chose. (Thanks @ifwlzs)
- With the owner's conversations opened up, agents on DingTalk and other platforms no longer take the owner's direct chat for a group chat. (Thanks @fenceo)
- The desktop pet and the request popup at the top of the screen can still be clicked and closed after an interface error. (Thanks @qinsx2002)
- A self-hosted Antumi relay no longer piles up timed checks on slow connections, and stopping it is no longer held up by unfinished requests. (Thanks @FuJ1aHu1)
- Commands started through `timeout`, `uv run`, `tmux`, `direnv` and the like, `find` and `awk`, and commands built from variables or wildcards can no longer be given “Allow and remember”. (Thanks @FuJ1aHu1, @lenville)
- Claude Code, Cursor and ZCode no longer skip your confirmation when uploading local files in the built-in browser. After you quote a web page, memories the agent writes wait for your confirmation. (Thanks @lenville)
- Installing or updating a plugin no longer leaves out the environment variables it reads or its checks on team members' actions. (Thanks @lenville)
- On Windows, other accounts can no longer see your terminal output through a read-only connection, and skill repositories an agent has used can be removed right away. (Thanks @QH4Ze)
- Pulling or deleting a remote branch on the Git page is no longer affected by a tag of the same name, and a crafted remote branch name can no longer make a pull run another program. (Thanks @QH4Ze)
- Searching plugin content with @ in the message box no longer hangs waiting for the plugin to exit after 5 seconds without an answer. (Thanks @QH4Ze)

## 2026.12.2 — 2026-12-30

### New features

- “Ports” can stop the services of the current task, the conversation or everything listed in one click, after showing which ports and how many processes are affected.
- The overview is now a workbench: handle approvals, questions and replies right there, and open any row as a full conversation in a dialog without leaving for the conversation page.
- A message box floats at the bottom of the overview: pick one of your agents, send the first message and chat in a dialog.
- The overview can move to its own window with the button at its top right, leaving the main window to conversations. Its old place says where it went and can show that window or bring it back. Desktop app only.
- “Settings → Appearance” lets you choose Stardust or Dot matrix for the reasoning effort slider in the model menu. The animation speeds up when Fast is on.
- A plugin's settings can let you pick a folder directly, and the plugin can then open conversations in it without you opening it first. The plugin has to support this.
- Plugins can let you choose a model. The plugin has to support this, and the choice only affects conversations that plugin opens.
- Quota settings let you choose how often each agent's quota is checked: Auto, Hourly or Manual only. With “Manual only” it is checked only when you click “Refresh now”.
- Markdown documents written or changed in a conversation open formatted on your phone when you tap their card in chat. Both the desktop and phone apps need updating.
- The first launch opens a setup page: get an agent ready (you can sign in right there), bring over your earlier work and begin. You can skip it at any time.
- New users can “Start with one thing”: understand a project, make a small change, have another agent review changes or open a group chat. One click fills in the message and you send it.
- Web access can be opened directly at `http://IP:port` on a trusted local network: enter it under “External addresses” and turn on “Allow connections from the local network”. The connection is not encrypted, and this is off by default.
- When a project folder holds several Git repositories, the Git panel lists them (two levels down) so you can pick one to view and work with.
- Plugin pages can play audio and video from your computer. The plugin has to support this.
- “Import sessions” in settings can filter by last activity, from the last 30 days to all history, and load older sessions. (Thanks @ifwlzs)
- The web version can download files from file links in chat and from the file panel, up to 100 MiB each. (Thanks @xuanxuanfeng)
- Right-click a project in the sidebar to pin it, open its folder, mark all as read or change its configuration. You can also add folders to a project that new conversations started with its + open with. (Thanks @QH4Ze)
- Code blocks in chat on the desktop and web have a “Wrap” button, so long lines can be read in a narrow window. (Thanks @Wabull)
- A custom background in Appearance can be set to “Chat only”: it covers the chat page and leaves the sidebar and other panels as they were. (Thanks @Wabull)

### Improvements

- Pull requests still open under automatic review now sit in “Running” or “Awaiting review” on the board and in the phone's task list, not in “Pending”. Their cards can open the conversation directly.
- When a pull request or issue under automatic analysis is merged or closed, its task on the board is completed instead of staying in “Pending”. Ones left over from before are cleaned up too.
- Installing a plugin first lists the environment variables it reads, and the plugin market's details show them too. System variables such as `HOME` are left out.
- The “Schedules” page shows run order, agent and scheduled time more clearly, and recent entries use different icons for started, cancelled and failed.
- “Available updates” groups the app, plugins and agents with icons and old and new versions. Checking for updates and opening settings stay in reach while you scroll.
- The number cards and click filters at the top of the overview are gone: counts sit beside each lane's title, and to-dos are under “Up next”, folded by default.
- “Statistics” is now its own page in the main menu instead of a tab in the overview, and its button in the status bar is gone.
- When a conversation ends, only the quota of the account it used is checked, not every agent's accounts.
- With the interface in English or another non-Chinese language, the release notes shown after an update are in English.
- With the interface in English or another non-Chinese language, you can join Discord directly from the community dialog and from “Settings → Support & feedback”.
- The number of images in one message now follows each agent's own limit: 100 for Claude Code, Codex and OpenCode, 10 for Kiro CLI and 20 for the others. The phone apps still allow 10.
- In the phone apps, tap the header of a card waiting for your answer or approval to fold it, read the conversation and unfold it again. What you filled in is kept.
- Schedules that could not start and routine runs that failed can be dismissed one by one on the overview. They stay in the history.
- An agent set to “Only dispatches” can lead a team, where it still only hands out work and reviews. It still cannot be picked as a member.
- With a lot of past delegations, the desktop and web versions show the conversation list sooner and fill in delegated conversations afterwards. (Thanks @xuanxuanfeng)
- With many past conversations, the web version loads the conversation list faster on slow networks and reconnects less often after sign-in. (Thanks @xuanxuanfeng)
- Hovering over a row in the conversation list shows quick pin and archive buttons on the right. (Thanks @QH4Ze)
- Long conversations stay smoother while an agent replies: messages are no longer all redrawn with every bit of text. (Thanks @QH4Ze)
- Code blocks in the phone apps (Android and iOS) wrap by default. Each one can switch wrapping and copy its original text in one tap. (Thanks @Wabull)
- After Claude Code compacts its context, the divider in chat shows the token counts before and after. (Thanks @Tong-bit-art)

### Fixes

- Codex and other agents installed through nvm and the like are no longer missed because the terminal configuration loads slowly. After installing one, “Check again” finds it without a restart (macOS and Linux).
- Ctrl+V no longer fails to paste in the terminal on Windows, and right-clicking in the desktop app's terminal can copy and paste.
- In a project without Git, clicking a changed file in chat shows that turn's edits instead of wrongly saying it is no longer among the changes.
- With the board filtered by project, creating a task from the board or with ⌘N no longer makes you pick the project again. The filtered one is the default.
- A conversation handling a pull request automatically is no longer stopped midway once it merges or closes the pull request. It finishes up and gives its conclusion.
- After automation stops because an issue changed, sending a message or retrying in the conversation is no longer interrupted at once.
- SSH servers that are slow to sign in no longer stay stuck on “Opening SSH tunnel”, and a failed connection shows the real reason.
- When ZCode fails to create a session, the real reason shows at once instead of after a timeout or as an unrelated log line.
- When your home folder's name contains a space, the first message after a handoff no longer shows Antumi's instructions to the agent.
- When an Antumi relay on the public internet recommends other relays at local or private network IPs, your computer and phone no longer connect to them. (Thanks @QH4Ze)
- When you sign in to a remote MCP server, a server on the public internet can no longer lead Antumi into your private network or this computer. Servers on your own network sign in as before. (Thanks @QH4Ze)
- The push address a phone registers can no longer point at the computer itself, and pushes no longer follow redirects. (Thanks @QH4Ze)
- When a new version of a plugin reads more environment variables, they are listed for you to confirm before updating instead of being read silently. (Thanks @QH4Ze)
- In-app updates no longer run an installer that has no checksum, and an installer that fails the check is deleted at once. (Thanks @QH4Ze)
- Files from a server opened with the default app are now security-checked by macOS and Windows as downloads. Office documents with macros and more disk image formats ask before opening. (Thanks @QH4Ze)
- Before an agent uploads local files to a web page in the built-in browser, the files are listed for you to confirm. Agents that ask by themselves, such as Claude Code, still follow their permission mode. (Thanks @QH4Ze)
- Redirections written without spaces (`echo hi>file`) and inline code in combined flags (`python3 -uc "…"`) can no longer be set to “Allow and remember”. (Thanks @QH4Ze)
- After a chat platform connection is turned off, someone's permission to ask is removed or the connection is locked down again, questions in progress stop reading project files, and delegated results that come back later are not posted there. (Thanks @QH4Ze)
- Copying the files listed in the project configuration into a new worktree no longer writes outside the worktree through symbolic links. (Thanks @QH4Ze)
- Coming back from settings no longer loses what you had just filled in for a new conversation, group chat or routine. (Thanks @QH4Ze)
- Group chat members limited to read-only tools can no longer get around that with calls that have no request ID to run other tools of an MCP server. (Thanks @QH4Ze)
- Pressing Enter while composing with an input method no longer picks a task dependency or branch by mistake. (Thanks @QH4Ze)
- Antigravity (agy's native ACP) retries by itself when it starts without a model list, instead of being stuck on the default model with no reasoning effort to choose. (Thanks @QH4Ze)
- Unsaved edits can still be undone after you switch files or close and reopen the file panel. (Thanks @QH4Ze)
- Closing the new task window asks first if you have typed anything, so pressing Esc by mistake no longer loses the draft. (Thanks @QH4Ze)
- HarmonyOS PC: environment variables whose values contain line breaks are no longer split into other variables, and closing a conversation no longer hangs at times. (Thanks @QH4Ze)
- HarmonyOS PC: when a preview file's address is opened directly in a browser, scripts in the file can no longer read Antumi's data. (Thanks @QH4Ze)
- HarmonyOS PC: files previewed in chat and external web pages can no longer call Antumi's local functions or read its access token. (Thanks @QH4Ze)
- Cleaning up attachments no longer deletes discussion text attachments mentioned only in conversation records, and it stalls the app for less time. (Thanks @QH4Ze)
- Saving the project configuration no longer drops the pull request target branch and draft setting already in `.antumi/project.json`. (Thanks @QH4Ze)
- An agent that exits just as the backend reconnects no longer loses its last reply. (Thanks @QH4Ze)
- Tasks in Japanese, and English tasks that only quote Chinese button names, are no longer taken for Chinese ones. If a task says which language to reply in, agents follow it. (Thanks @QH4Ze)
- Accepting a Codex prompt suggestion no longer puts footers from the end of the reply, such as source counts, into the message box. (Thanks @kyalpha313)
- Delegation records load in batches, so a long history no longer keeps the phone apps from showing members at work. (Thanks @xuanxuanfeng)
- The phone apps (Android, iOS and HarmonyOS) refresh the working state when you open a conversation, so an outdated state no longer keeps messages from being sent to an agent that has stopped. (Thanks @xuanxuanfeng)
- Phone emulators and self-hosted Antumi relays no longer stop because a refused connection drops midway. (Thanks @lenville)
- When Codex calls several tools of the same MCP server at once, an approval card no longer names a different tool. What you allow is what the card says. (Thanks @lenville)
- When watching a pull request, comments from strangers on GitLab and CNB no longer wake the agent. For public CNB repositories the token needs the `repo-manage:r` permission. (Thanks @lenville)
- Agents now ask before installing or starting an app or opening a link in a phone emulator, instead of doing it directly. (Thanks @lenville)
- Your approval for an agent to open a pull request or run a command can no longer be used for a different branch or folder. (Thanks @lenville)
- When an agent checks a pull request, comments, branch names and check names written by others are marked as reference material and no longer mixed into Antumi's own instructions. (Thanks @lenville)
- Memories an agent writes after reading pull request comments, or routine results that contain outside content, now wait for your confirmation instead of taking effect directly. (Thanks @lenville)
- Temporary audio for voice input and read aloud is no longer kept in a fixed folder, so others on a shared Linux computer cannot read it. (Thanks @lenville)
- While a Codex, Pi or omp conversation has a plan awaiting approval, sending an ordinary message no longer counts as approving and running it. The plan still waits for you to confirm on its card. (Thanks @Tong-bit-art)
- Codex leading a team no longer waits idly on its own subagents. It gives the work to team members. (Thanks @Tong-bit-art)
- When a team member is responsible for only some folders, files changed outside them are marked in the result the leader gets. (Thanks @Tong-bit-art)
- When team members, delegations or dispatched tasks return more than 20,000 characters, the result says it was cut and how to read it all, instead of silently losing the rest. (Thanks @Tong-bit-art)
- Before a team's task is submitted for review, the checks in the project configuration run first. If they fail, the output goes back to the leader to fix instead of the task moving straight to review. (Thanks @Tong-bit-art)
- After you add or remove the agents and teams an agent can call, the @ list and delegation in existing conversations no longer stay on the old list. No new conversation is needed. (Thanks @Tong-bit-art)
- Codex, Claude Code and Kiro installed through a Homebrew cask no longer show an unknown source. You can see the latest version and upgrade directly. (Thanks @CJstate)
- After you filter the Tasks page by project in the phone apps (Android, iOS and HarmonyOS), the awaiting review count at the top no longer includes other projects' tasks. (Thanks @Wabull)
- When agents or terminals print a lot in a short time, the backend no longer runs out of memory from data waiting to be sent. (Thanks @LazyBoom)
- With the sidebar collapsed to icons, hovering over “Tasks” now shows its name and how many are waiting for you. (Thanks @f-e-n-g-0531)

### New plugins

- Code Review: review GitHub pull requests in the side panel, with an agent's findings, inline drafts and review submission. (By @QH4Ze)
- Knowledge Archive: after each turn, summarizes the problems and how they were solved into your knowledge base folder. (By @sxgou)
