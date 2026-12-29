import QtQuick
import QtTest
import Quickshell.Io
import qs.Services

Item {
    id: host
    width: 800; height: 500
    Component { id: launcher; GopassDmsLauncher {} }

    TestCase {
        name: "UsernameLauncher"
        when: windowShown
        property var root
        readonly property string binary: "inert-gopass"
        readonly property string path: "-fictional:entry"
        readonly property string usernameInput: "fictional username candidate"
        readonly property string retryInput: "fictional replacement candidate"
        readonly property string legacyInput: "fictional legacy candidate"
        readonly property string absent: "key not found in entry"
        readonly property string empty: "empty secret. see https://go.gopass.pw/faq#empty-secret"
        readonly property string busy: "Another gopass unlock is in progress"
        readonly property string missing: "No username found: neither user nor username is present"
        readonly property string failure: "Username copy failed: could not read or decrypt the entry, or copy was cancelled"
        readonly property string retryMessage: "Could not read or decrypt the entry. Enter a passphrase to retry."

        function init() {
            Probe.starts = []; Probe.prompts = []; ToastService.messages = []
            root = launcher.createObject(host, {gopassBinary: binary})
            verify(root !== null)
        }
        function cleanup() { root.destroy(); root = null; wait(0) }
        function menu(label) {
            var item = root.getContextMenuActions({action: "copy:" + path}).find(a => a.text === label)
            verify(item !== undefined)
            item.action()
        }
        function prompt() {
            verify(Probe.prompts.length > 0)
            var dialog = Probe.prompts[Probe.prompts.length - 1]
            verify(dialog && dialog.visible)
            return dialog
        }
        function submit(value) {
            var dialog = prompt()
            dialog.submitted(value)
            return dialog
        }
        function last() {
            verify(Probe.starts.length > 0)
            return Probe.starts[Probe.starts.length - 1]
        }
        function lookup(field, candidate) {
            var start = last()
            compare(start.argv, [binary, "show", "-c", "--", path, field])
            compare(start.candidate, candidate)
            compare(start.proc.stdout, null) // No subscription to potentially sensitive stdout.
            compare(start.proc.environment.GOPASS_NO_NOTIFY, "true")
            return start.proc
        }
        function deliverPinentry() {
            root._detectPinentryDms()
            last().proc.stdout.text = '<PS>{"pinentryDms":{"enabled":true}}<GC>pinentry-program /dummy/bin/pinentry-dms\n'
            last().proc.complete(0, 0)
            verify(root._pinentryDmsAvailable)
        }
        function refuse(label) {
            var processes = Probe.starts.length
            var prompts = Probe.prompts.length
            var notices = ToastService.messages.length
            menu(label)
            compare(Probe.starts.length, processes)
            compare(Probe.prompts.length, prompts)
            compare(ToastService.messages.slice(notices), [busy])
        }

        function test_active_fallback_ignores_stale_result_data() {
            return [{tag: "builtin", pinentry: false, diagnostic: "\r\nError: " + absent + "\r\n"},
                    {tag: "pinentry", pinentry: true, diagnostic: absent}]
        }
        function test_active_fallback_ignores_stale_result(data) {
            if (data.pinentry) deliverPinentry()
            var before = Probe.starts.length
            menu("Copy username")
            if (!data.pinentry) submit(usernameInput)
            var candidate = data.pinentry ? undefined : usernameInput
            var first = lookup("user", candidate)
            first.complete(11, 0, data.diagnostic)
            var second = lookup("username", candidate)
            verify(second !== first)
            first.complete(11, 0, empty) // A duplicate from the previous QObject is stale.
            compare(Probe.starts.length, before + 2)
            compare(ToastService.messages, [])
            second.complete(11, 0, absent)
            compare(ToastService.messages, [missing])
            compare(root._usernamePassphrase, data.pinentry ? "" : usernameInput)
        }

        function test_non_absence_never_falls_back_data() {
            return [
                {tag: "empty", status: 0, diagnostic: empty, notice: "Username not copied: the user field is empty"},
                {tag: "error-with-absence-suffix", status: 0, diagnostic: "fictional read failure\n" + absent, notice: failure},
                {tag: "crash-with-exact-absence", status: 1, diagnostic: absent, notice: failure}
            ]
        }
        function test_non_absence_never_falls_back(data) {
            menu("Copy username")
            submit(usernameInput)
            lookup("user", usernameInput).complete(11, data.status, data.diagnostic)
            compare(Probe.starts.length, 1)
            compare(ToastService.messages, [data.notice])
            menu("Copy password") // Neither recognized empty nor an error may leave the busy state set.
            submit(legacyInput)
            compare(last().candidate, legacyInput)
        }

        function test_late_pinentry_drops_candidate_data() {
            return [{tag: "waiting"}, {tag: "in-flight"}]
        }
        function test_late_pinentry_drops_candidate(data) {
            menu("Copy username")
            var stale = prompt()
            var first = null
            if (data.tag === "in-flight") {
                submit(usernameInput)
                first = lookup("user", usernameInput)
            }
            deliverPinentry()
            if (first === null) {
                first = lookup("user", undefined)
                stale.submitted(usernameInput)
                stale.closed()
            }
            first.complete(11, 0, absent)
            lookup("username", undefined).complete(11, 0, absent)
            verify(!stale.visible)
            compare(root._usernamePassphrase, "")
            compare(root._passphrase, "")
            compare(ToastService.messages, [missing])
        }

        function test_legacy_failed_start_releases_without_transfer() {
            menu("Copy password")
            refuse("Copy username") // Waiting legacy prompt is a real overlap.
            var legacyPrompt = submit(legacyInput)
            var legacy = last().proc
            verify(legacy.running)
            refuse("Copy username")
            legacy.failedStart()
            // Baseline leaves this legacy prompt visible after a failed launch.
            legacyPrompt.close()
            menu("Copy username")
            compare(Probe.starts.length, 1) // Legacy cache cannot silently launch username.
            var usernamePrompt = submit(usernameInput)
            var active = lookup("user", usernameInput)
            legacy.complete(11, 0, "fictional late legacy failure")
            verify(usernamePrompt.visible)
            active.complete(0, 0)
            compare(root._usernamePassphrase, "")
        }

        function test_username_failed_start_releases_both_domains_data() {
            return [{tag: "first"}, {tag: "fallback"}]
        }
        function test_username_failed_start_releases_both_domains(data) {
            menu("Copy username")
            refuse("Copy password")
            var previous = submit(usernameInput)
            if (data.tag === "fallback") lookup("user", usernameInput).complete(11, 0, absent)
            lookup(data.tag === "fallback" ? "username" : "user", usernameInput).failedStart()
            verify(!previous.visible)
            compare(ToastService.messages.slice(-1), ["Username copy failed: could not start gopass"])
            menu("Copy password")
            submit(legacyInput)
            last().proc.complete(0, 0)
            menu("Copy username")
            submit(usernameInput)
            lookup("user", usernameInput).complete(0, 0)
        }

        function test_username_cancel_holds_busy_only_until_child_stops() {
            menu("Copy username")
            var waiting = prompt()
            waiting.requestActivate()
            tryVerify(() => waiting.active && waiting.activeFocusItem
                           && waiting.activeFocusItem.leftIconName === "vpn_key")
            keyClick(Qt.Key_Escape)
            verify(!waiting.visible)
            compare(Probe.starts.length, 0)
            menu("Copy username")
            var active = submit(usernameInput)
            var old = lookup("user", usernameInput)
            old.deferStop = true
            active.close()
            verify(!active.visible)
            verify(old.running, "The mock must keep the stopping child alive until its result")
            compare(old.environment.GOPASS_AGE_PASSWORD, undefined)
            refuse("Copy password")
            // No process-owned signal API on this mock. The grace period
            // must not release exclusion while the old writer reports live.
            wait(1200)
            verify(old.running)
            refuse("Copy username")
            old.complete(11, 0, absent)
            compare(Probe.starts.length, 1) // Cancelled child must not start a fallback.
            menu("Copy username")
            var replacement = submit(usernameInput)
            old.complete(11, 0, absent)
            verify(replacement.visible)
            lookup("user", usernameInput).complete(0, 0)
            menu("Copy password")
            submit(legacyInput)
            compare(last().candidate, legacyInput)
        }

        function test_cancelled_child_stops_without_exit_data() {
            return [{tag: "watch", viaWatch: true}, {tag: "next activation", viaWatch: false}]
        }
        function test_cancelled_child_stops_without_exit(data) {
            menu("Copy username")
            var oldPrompt = submit(usernameInput)
            var old = lookup("user", usernameInput)
            old.deferStop = true
            oldPrompt.close()
            verify(old.running)
            compare(old.environment.GOPASS_AGE_PASSWORD, undefined)
            refuse("Copy username")
            old.stopWithoutExit()
            verify(!old.running)
            if (data.viaWatch)
                tryCompare(root, "_stoppingUsernameProcess", null, 750)
            menu("Copy username")
            var replacement = submit(retryInput)
            if (!data.viaWatch)
                old.complete(11, 0, absent) // Late callback before deferred QObject destruction.
            verify(replacement.visible)
            compare(Probe.starts.length, 2)
            lookup("user", retryInput).complete(0, 0)
            compare(root._usernamePassphrase, "")
        }

        function test_cancel_escalation_requires_owned_stable_child_data() {
            return [{tag: "owned stable PID", before: 4321, after: 4321, expected: [9]},
                    {tag: "no signal method", before: 4321, after: 4321, noSignal: true},
                    {tag: "PID unavailable", before: undefined, after: undefined},
                    {tag: "PID available only after cancel", before: undefined, after: 4321},
                    {tag: "changed PID", before: 4321, after: 4322},
                    {tag: "zero PID", before: 0, after: 0},
                    {tag: "init PID", before: 1, after: 1},
                    {tag: "negative PID", before: -4321, after: -4321},
                    {tag: "fractional PID", before: 4321.5, after: 4321.5},
                    {tag: "string PID", before: "4321", after: "4321"}]
        }
        function test_cancel_escalation_requires_owned_stable_child(data) {
            menu("Copy username")
            var dialog = submit(usernameInput)
            var old = lookup("user", usernameInput)
            var attempts = []
            old.processId = data.before
            if (!data.noSignal)
                old["signal"] = number => attempts.push(number)
            old.deferStop = true
            dialog.close()
            verify(old.running && old.stopWatch.running)
            compare(old.environment.GOPASS_AGE_PASSWORD, undefined)
            old.processId = data.after
            // Drive the real QML handler without waiting for wall-clock ticks.
            for (var i = 0; i < 9; ++i) old.stopWatch.triggered()
            compare(attempts, [])
            for (var j = 0; j < 11; ++j) old.stopWatch.triggered()
            compare(attempts, data.expected || [])
            refuse("Copy password")
            old.stopWithoutExit()
            tryCompare(root, "_stoppingUsernameProcess", null, 750)
            menu("Copy password")
            verify(prompt().visible)
        }

        function test_stale_cancel_watch_cannot_signal_or_release_new_owner() {
            menu("Copy username")
            var dialog = submit(usernameInput)
            var old = lookup("user", usernameInput)
            var attempts = []
            old.processId = 4321
            old["signal"] = number => attempts.push(number)
            old.deferStop = true
            dialog.close()
            old.complete(11, 0, absent)
            // Before deferred destruction, model a stale timer with the old
            // running flag still set, and a different stopping owner.
            verify(old.running && !old.stopWatch.running)
            menu("Copy username")
            var nextDialog = submit(retryInput)
            var next = lookup("user", retryInput)
            next.deferStop = true
            nextDialog.close()
            old.stopWatch.polls = 9
            old.stopWatch.triggered()
            compare(attempts, [])
            compare(root._stoppingUsernameProcess, next)
            refuse("Copy password")
            next.stopWithoutExit()
            tryCompare(root, "_stoppingUsernameProcess", null, 750)
        }

        function startCachedRetry(waitForConsent) {
            menu("Copy username")
            lookup("user", usernameInput).complete(11, 0, absent)
            var launches = Probe.starts.length
            var notices = ToastService.messages.length
            lookup("username", usernameInput).complete(11, 0, "fictional private read detail")
            compare(Probe.starts.length, launches)
            compare(ToastService.messages.length, notices)
            compare(prompt().errorText, retryMessage)
            compare(root._usernamePassphrase, usernameInput)
            return waitForConsent ? prompt() : submit(retryInput)
        }
        function test_late_pinentry_waiting_manual_retry_requires_new_activation() {
            menu("Copy username")
            submit(usernameInput)
            lookup("user", usernameInput).complete(11, 0, empty)
            var stale = startCachedRetry(true)
            var launches = Probe.starts.length
            deliverPinentry()
            compare(Probe.starts.length, launches + 1) // Only the inert detection process started.
            compare(root._usernamePassphrase, "")
            compare(root._usernameRequest, null)
            verify(!stale.visible)
            stale.submitted(retryInput)
            stale.cancelled()
            compare(Probe.starts.length, launches + 1)

            menu("Copy username")
            var next = lookup("user", undefined)
            stale.submitted(retryInput)
            stale.cancelled()
            compare(Probe.starts.length, launches + 2)
            compare(root._usernameRequest.process, next)
            next.complete(0, 0)
        }
        function test_cached_failure_requires_fresh_manual_proof() {
            menu("Copy username")
            submit(usernameInput)
            lookup("user", usernameInput).complete(11, 0, empty)
            compare(root._usernamePassphrase, usernameInput)

            var cancelled = startCachedRetry()
            var late = lookup("user", retryInput)
            cancelled.close()
            late.complete(11, 0, empty)
            compare(root._usernamePassphrase, usernameInput)

            startCachedRetry()
            lookup("user", retryInput).complete(0, 0)
            compare(root._usernamePassphrase, usernameInput)

            startCachedRetry()
            lookup("user", retryInput).complete(11, 0, "fictional private read detail")
            compare(root._usernamePassphrase, usernameInput)
            compare(root._usernameRequest, null)
            compare(ToastService.messages.slice(-1), [failure])

            startCachedRetry()
            lookup("user", retryInput).complete(11, 0, empty)
            compare(root._usernamePassphrase, retryInput)
            compare(root._passphrase, "")
        }

        function test_add_path_survives_busy_refusal() {
            menu("Add new secret")
            var dialog = root._pathDialog
            dialog.requestActivate()
            tryVerify(() => dialog.activeFocusItem && dialog.activeFocusItem.leftIconName === "folder")
            var field = dialog.activeFocusItem
            field.text = "  fictional/typed-path  "
            menu("Copy username")
            field.accepted()
            verify(dialog.visible)
            compare(field.text, "  fictional/typed-path  ")
            compare(ToastService.messages, [busy])
            prompt().close()
            field.accepted()
            verify(!dialog.visible)
            compare(field.text, "")
            compare(root._pendingSecret, "fictional/typed-path")
            compare(root._passphraseDialog.visible, true)
        }

        function test_confirmed_cache_does_not_transfer_to_legacy() {
            menu("Copy username")
            submit(usernameInput)
            lookup("user", usernameInput).complete(0, 0)
            menu("Copy username")
            submit(usernameInput) // Quiet success alone did not prime the cache.
            lookup("user", usernameInput).complete(11, 0, absent)
            compare(root._usernamePassphrase, "") // Not until the fallback finishes.
            lookup("username", usernameInput).complete(0, 0)
            var prompts = Probe.prompts.length
            menu("Copy username")
            compare(Probe.prompts.length, prompts)
            lookup("user", usernameInput).complete(0, 0)
            menu("Copy password")
            submit(legacyInput) // Independent cold legacy domain still needs its own prompt.
            compare(last().candidate, legacyInput)
            compare(root._usernamePassphrase, usernameInput)
        }
    }
}
