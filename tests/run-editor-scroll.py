#!/usr/bin/env python3
"""Run the real editor QML offscreen with Qt Quick Test, without DMS or gopass.

Usage: python3 tests/run-editor-scroll.py [qmltestrunner-path] [Qt Test options]
An installed or locally extracted Qt 6 with Quick Controls and QtTest is needed.
"""

import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from xml.sax.saxutils import escape


HERE = Path(__file__).resolve().parent
LAUNCHER = (HERE.parent / "GopassDmsLauncher.qml").read_text(encoding="utf-8")


def block(declaration):
    match = re.search(rf"^    {re.escape(declaration)}[^\n]*\n[\s\S]*?^    }}$", LAUNCHER, re.M)
    if not match:
        raise ValueError(f"Launcher declaration not found: {declaration}")
    return match[0]


def harness():
    editor = block("property Component editDialogComponent:").replace(
        "id: editDlg\n",
        "id: editDlg\n"
        "            property alias testEditor: editor\n"
        "            property alias testFlick: flick\n"
        "            property alias testBar: editorScroll\n",
        1,
    )
    view = block("property Component viewDialogComponent:").replace(
        "id: viewDlg\n", "id: viewDlg\n            property alias testView: viewArea\n", 1
    )
    imports = [line for line in LAUNCHER.splitlines() if re.match(r"^import QtQuick(?:\s|\.Controls\b|$)", line)]
    return "\n".join(imports) + "\n" + """
Item {
    id: root
    property var _passphraseDialog: null
    property var _editDialog: null
    property var _viewDialog: null
    property string savedPath
    property string savedText

    function _saveSecret(path, text) { savedPath = path; savedText = text }

    // Only the host window and DMS decoration are replaced; scrolling, editing
    // and saved-text extraction run in real QtQuick.
    component FloatingWindow: Item {
        width: implicitWidth
        height: implicitHeight
        property string title
        property color color
        signal closed()
    }
    component StyledText: Text {}
    component DankIcon: Item {
        property string name
        property int size
        property color color
        width: size
        height: size
    }
    QtObject {
        id: theme
        readonly property int spacingL: 16
        readonly property int spacingM: 12
        readonly property int spacingS: 6
        readonly property int fontSizeLarge: 18
        readonly property int fontSizeMedium: 14
        readonly property int fontSizeSmall: 13
        readonly property int iconSize: 20
        readonly property int cornerRadius: 4
        readonly property color surfaceContainer: "#242424"
        readonly property color surfaceContainerHigh: "#444444"
        readonly property color surfaceText: "white"
        readonly property color primary: "#b0c0e0"
        readonly property color outlineMedium: "gray"
        function withAlpha(color, alpha) { return Qt.rgba(color.r, color.g, color.b, alpha) }
    }
""" + "\n".join([editor, view] + [block(f"function {name}(") for name in (
        "_openEditDialog", "_openViewDialog", "_colorizeDigits", "_normalizeText",
    )]).replace("Theme.", "theme.") + "\n}\n"


def main():
    runner = shutil.which(sys.argv[1] if len(sys.argv) > 1 else "qmltestrunner")
    if not runner:
        raise SystemExit("Qt Quick Test not found; supply a qmltestrunner path")
    with tempfile.TemporaryDirectory(prefix="gopass-editor-tests-") as temp_dir:
        temp = Path(temp_dir)
        (temp / "EditorHarness.qml").write_text(harness(), encoding="utf-8")
        shutil.copyfile(HERE / "tst_editor_scroll.qml", temp / "tst_editor_scroll.qml")
        font_dir = escape(os.environ.get("QT_TEST_FONT_DIR", "/usr/share/fonts"))
        (temp / "fonts.conf").write_text(
            f"<fontconfig><dir>{font_dir}</dir><cachedir>{temp}/fonts-cache</cachedir></fontconfig>",
            encoding="utf-8",
        )
        env = {key: os.environ[key] for key in (
            "PATH", "LD_LIBRARY_PATH", "QT_PLUGIN_PATH", "QML_IMPORT_PATH", "QML2_IMPORT_PATH",
        ) if key in os.environ}
        env.update({key: temp_dir for key in (
            "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
        )})
        env.update(QT_QPA_PLATFORM="offscreen", QT_QUICK_BACKEND="software",
                   QT_QUICK_CONTROLS_STYLE="Basic", FONTCONFIG_FILE=str(temp / "fonts.conf"))
        return subprocess.run([runner, "-input", temp_dir, *sys.argv[2:]], env=env, cwd=temp_dir).returncode


if __name__ == "__main__":
    sys.exit(main())
