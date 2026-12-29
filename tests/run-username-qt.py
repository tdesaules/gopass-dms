#!/usr/bin/env python3
"""Run the full launcher with inert mocks: python3 tests/run-username-qt.py [qmltestrunner]."""

import argparse
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from xml.sax.saxutils import escape


HERE = Path(__file__).resolve().parent
# Values beginning with '*' are registered as QML singletons.
MODULES = {
    "Quickshell": {"ImportMarker": "QtObject {}"},
    "Quickshell.Io": {
        "Probe": "*QtObject { property var starts: []; property var prompts: [] }",
        "Process": """
import Quickshell.Io
QtObject {
    id: self
    property bool running: false
    property var command: []
    property var environment: ({})
    property QtObject stderr
    property QtObject stdout
    property bool deferStop: false
    property var processId: undefined
    property var signal: undefined // Optional mock callback; never makes an OS call.
    signal exited(int exitCode, int exitStatus)

    // Setting running=false requests a stop; delivery of the terminal event is
    // separate. Model both immediate and delayed transitions without any child.
    Behavior on running {
        enabled: self.deferStop && self.running
        SequentialAnimation {
            PauseAnimation { duration: 60000 }
            PropertyAction {}
        }
    }
    onRunningChanged: if (running) {
        Probe.starts.push({ proc: self, argv: command.slice(),
                            candidate: environment.GOPASS_AGE_PASSWORD })
    }
    function failedStart() { running = false } // No exited signal in Quickshell.
    function stopWithoutExit() {
        deferStop = false
        running = false
    }
    function complete(code, status, diagnostic) {
        if (diagnostic !== undefined && stderr) {
            if (stderr.text !== undefined) stderr.text = diagnostic
            else stderr.read(diagnostic)
        }
        exited(code, status)
        if (running && !deferStop) running = false
    }
} """,
        "SplitParser": "QtObject { signal read(string line) }",
        "StdioCollector": 'QtObject { property string text: "" }',
    },
    "qs.Common": {"Theme": """*QtObject {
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
        readonly property color surfaceVariantText: "white"
        readonly property color primary: "#b0c0e0"
        readonly property color outlineMedium: "gray"
        readonly property color outline: "gray"
        readonly property color error: "red"
        function withAlpha(color, alpha) { return Qt.rgba(color.r, color.g, color.b, alpha) }
    }"""},
    "qs.Services": {"ToastService": "*QtObject { property var messages: []; function showInfo(message) { messages.push(message) } }"},
    "qs.Widgets": {
        "FloatingWindow": """
import Quickshell.Io
Window {
    id: self
    property real implicitWidth: 0
    property real implicitHeight: 0
    width: implicitWidth
    height: implicitHeight
    signal closed()
    onClosing: () => closed()
    onVisibleChanged: if (visible && title === "Gopass Passphrase") Probe.prompts.push(self)
}""",
        "StyledText": "Text {}",
        "DankIcon": "Item { property string name; property int size; property color color; width: size; height: size }",
        "DankTextField": """TextInput {
            property string placeholderText
            property bool passwordVisible
            property bool showPasswordToggle
            property string leftIconName
            height: 24
        }""",
    },
}


def write_mocks(imports):
    for module, types in MODULES.items():
        directory = imports.joinpath(*module.split("."))
        directory.mkdir(parents=True, exist_ok=True)
        registrations = [f"module {module}"]
        for name, body in types.items():
            singleton = body.startswith("*")
            prefix = "singleton " if singleton else ""
            registrations.append(f"{prefix}{name} 1.0 {name}.qml")
            pragma = "pragma Singleton\n" if singleton else ""
            (directory / f"{name}.qml").write_text(
                f"{pragma}import QtQuick\n{body.removeprefix('*').strip()}\n", encoding="utf-8"
            )
        (directory / "qmldir").write_text("\n".join(registrations) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runner", nargs="?", default="qmltestrunner")
    parser.add_argument("cases", nargs="*", help="optional Qt Quick Test case names")
    args = parser.parse_args()
    runner = shutil.which(args.runner)
    if not runner:
        parser.error("Qt Quick Test not found; supply a qmltestrunner path")
    with tempfile.TemporaryDirectory(prefix="gopass-username-qt-") as temp_dir:
        temp = Path(temp_dir)
        imports = temp / "imports"
        write_mocks(imports)
        # Copy the production launcher verbatim, not extracted JS or QML.
        for source in (HERE.parent / "GopassDmsLauncher.qml", HERE / "tst_copy_username.qml"):
            shutil.copyfile(source, temp / source.name)
        fonts = escape(os.environ.get("QT_TEST_FONT_DIR", "/usr/share/fonts"))
        fonts_conf = temp / "fonts.conf"
        fonts_conf.write_text(
            f"<fontconfig><dir>{fonts}</dir><cachedir>{temp}/fonts-cache</cachedir></fontconfig>",
            encoding="utf-8",
        )
        env = {key: os.environ[key] for key in (
            "PATH", "LD_LIBRARY_PATH", "QT_PLUGIN_PATH", "QML_IMPORT_PATH", "QML2_IMPORT_PATH",
        ) if key in os.environ}
        env["QML_IMPORT_PATH"] = os.pathsep.join(filter(None, (str(imports), env.get("QML_IMPORT_PATH"))))
        env.update({key: str(temp) for key in (
            "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
        )})
        env.update(QT_QPA_PLATFORM="offscreen", QT_QUICK_BACKEND="software",
                   QT_QUICK_CONTROLS_STYLE="Basic", FONTCONFIG_FILE=str(fonts_conf))
        return subprocess.run([str(Path(runner).resolve()), "-input", str(temp), *args.cases], env=env, cwd=temp).returncode


if __name__ == "__main__":
    raise SystemExit(main())
