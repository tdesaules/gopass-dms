import QtQuick
import QtTest

Item {
    width: 800
    height: 600

    EditorHarness { id: launcher }

    TestCase {
        name: "EditorScroll"
        when: windowShown

        readonly property var dialog: launcher._editDialog
        readonly property var editor: dialog ? dialog.testEditor : null
        readonly property var flick: dialog ? dialog.testFlick : null
        readonly property var bar: dialog ? dialog.testBar : null
        readonly property string certificate: {
            var lines = ["-----BEGIN FICTIONAL CERTIFICATE-----", ""]
            for (var i = 0; i < 38; ++i)
                lines.push("Line " + i + ": ABCDEF0123456789abcdef0123456789ABCDEF & <demo>")
            lines.push("-----END FICTIONAL CERTIFICATE-----")
            return lines.join("\n")
        }

        function textOf(area) {
            return launcher._normalizeText(area.getText(0, area.length))
        }

        function open(path, text) {
            launcher._openEditDialog(path, text)
            tryCompare(editor, "activeFocus", true)
        }

        function verifyAt(position) {
            // ScrollBar's internal thumb geometry may use subpixel positions.
            fuzzyCompare(flick.contentY, position, 1)
            fuzzyCompare(bar.position, (position - flick.originY) / flick.contentHeight, 0.01)
        }

        function verifyCaretVisible() {
            tryVerify(function() {
                var caret = editor.cursorRectangle
                return caret.y >= flick.contentY - 1
                        && caret.y + caret.height <= flick.contentY + flick.height + 1
            })
        }

        function cleanup() {
            if (dialog) {
                dialog.hide()
                dialog.width = dialog.implicitWidth
                dialog.height = dialog.implicitHeight
            }
            if (launcher._viewDialog)
                launcher._viewDialog.hide()
        }

        function test_add_exact_fit_insert_and_remove_overflow() {
            // The Add workflow enters this shared dialog with an empty buffer.
            open("fake-new", "")
            verify(!bar.visible)
            keyClick(Qt.Key_A)
            compare(textOf(editor), "a")
            verify(!bar.visible)
            var widthWithoutBar = editor.width

            dialog.height += editor.implicitHeight - flick.height
            compare(editor.implicitHeight, flick.height)
            verify(!bar.visible)

            // Paste-equivalent rich-text insertion, without calling paste() or
            // touching even the offscreen platform's clipboard.
            editor.insert(editor.length, launcher._colorizeDigits("\n" + certificate))
            tryCompare(bar, "visible", true)
            compare(editor.width, widthWithoutBar)
            verify(bar.x + bar.width < flick.x)
            compare(bar.y, flick.y)
            compare(bar.height, flick.height)
            fuzzyCompare(bar.size, flick.height / flick.contentHeight, 0.01)
            compare(textOf(editor), "a\n" + certificate)

            keyClick(Qt.Key_End, Qt.ControlModifier)
            verifyCaretVisible()
            verify(flick.contentY > flick.originY)
            editor.remove(1, editor.length)
            compare(textOf(editor), "a")
            tryCompare(bar, "visible", false)
            verifyAt(flick.originY)
            compare(bar.size, 1)
            compare(editor.width, widthWithoutBar)
            keyClick(Qt.Key_End)
            keyClick(Qt.Key_X)
            keyClick(Qt.Key_Return, Qt.ControlModifier)
            compare(launcher.savedText, "ax")
            compare(launcher.savedPath, "fake-new")
        }

        function test_edit_wheel_drag_caret_selection_and_save() {
            open("fake-edit", certificate)
            tryCompare(bar, "visible", true)
            verifyAt(flick.originY)
            var last = flick.originY + flick.contentHeight - flick.height

            mouseWheel(flick, flick.width / 2, flick.height / 2, 0, -120)
            tryVerify(function() { return flick.contentY > flick.originY && bar.position > 0 })
            // Wheel navigation must not snap back to the caret at the start.
            wait(250)
            verify(flick.contentY > flick.originY)
            verifyAt(flick.contentY)
            mouseWheel(flick, flick.width / 2, flick.height / 2, 0, -120 * 80)
            tryVerify(function() { return Math.abs(flick.contentY - last) < 1 })
            verifyAt(last)
            mouseWheel(flick, flick.width / 2, flick.height / 2, 0, 120 * 80)
            tryVerify(function() { return Math.abs(flick.contentY - flick.originY) < 1 })
            verifyAt(flick.originY)

            var thumb = bar.contentItem
            mouseDrag(bar, bar.width / 2, thumb.y + thumb.height / 2, 0, bar.height - 2)
            tryVerify(function() { return Math.abs(flick.contentY - last) < 1 })
            verifyAt(last)
            compare(editor.cursorPosition, 0)

            mouseDrag(bar, bar.width / 2, thumb.y + thumb.height / 2, 0, 2 - bar.height)
            tryVerify(function() { return Math.abs(flick.contentY - flick.originY) < 1 })
            verifyAt(flick.originY)

            keyClick(Qt.Key_End, Qt.ControlModifier)
            verifyCaretVisible()
            verifyAt(last)
            keyClick(Qt.Key_Left, Qt.ShiftModifier)
            compare(editor.selectedText, "-")
            verifyCaretVisible()
            keyClick(Qt.Key_End)
            keyClick(Qt.Key_Return)
            keyClick(Qt.Key_7)
            verifyCaretVisible()
            verify(flick.contentY > last)
            keyClick(Qt.Key_Return, Qt.ControlModifier)
            compare(launcher.savedPath, "fake-edit")
            compare(launcher.savedText, certificate + "\n7")

            var sameWindow = dialog
            open("fake-reopen", launcher.savedText)
            compare(dialog, sameWindow)
            compare(textOf(editor), certificate + "\n7")
            verifyAt(flick.originY)
            open("fake-short", "Short 7")
            compare(dialog, sameWindow)
            tryCompare(bar, "visible", false)
            verifyAt(flick.originY)
            compare(editor.cursorPosition, 0)
            compare(editor.selectedText, "")
        }

        function test_wrapping_and_viewport_resize() {
            var longLine = "wrapped 01 ".repeat(12) + "end"
            open("fake-wrap", longLine)
            var oneLineHeight = editor.cursorRectangle.height
            verify(editor.implicitHeight > oneLineHeight)
            verify(!bar.visible)
            var wideHeight = editor.implicitHeight
            dialog.height += wideHeight - flick.height
            compare(editor.implicitHeight, flick.height)
            verify(!bar.visible)

            dialog.width = 290
            tryCompare(bar, "visible", true)
            verify(editor.implicitHeight > wideHeight)
            var smallerThumb = bar.size
            dialog.height += oneLineHeight
            tryVerify(function() { return bar.size > smallerThumb })
            compare(textOf(editor), longLine)

            dialog.width = dialog.implicitWidth
            tryCompare(bar, "visible", false)
            verifyAt(flick.originY)
            keyClick(Qt.Key_Return, Qt.ControlModifier)
            compare(launcher.savedText, longLine)
        }

        function test_view_remains_read_only() {
            launcher._openViewDialog("fake-view", certificate)
            var view = launcher._viewDialog.testView
            verify(view.readOnly)
            compare(textOf(view), certificate)
        }
    }
}
