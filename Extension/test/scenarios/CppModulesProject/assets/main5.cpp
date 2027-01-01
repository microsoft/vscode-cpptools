// Module importer with no compile_commands.json entry: it is parsed with
// the default configuration (which still receives the module interface
// file search directory through the language server process environment).
// Used by the module generation recovery test: its first parse happens
// while the module interface file is absent, and a watched module edit
// must restore the module and refresh this ALREADY-OPEN document.
//
// This importer intentionally imports ONLY the module whose interface file
// the recovery test deletes: the IntelliSense engine keeps parsed module
// interface files open, so importing "math" here would lock its file and
// interfere with the surrounding tests' regenerations.
//
// IntelliSense support for C++20 modules is tracked at
// https://github.com/microsoft/vscode-cpptools/issues/6302.

import geometry;

int main()
{
    return square_area(3);
}
