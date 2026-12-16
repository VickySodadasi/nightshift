import ts from 'typescript';

// Parse only the pinned blob. Without libraries or imports, a resolved name is
// a local binding, not the global built-in we intend to use.
export function qualifyParseInt(source, { file, line, offset }) {
  const options = { allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest };
  const host = ts.createCompilerHost(options);
  const unit = ts.createSourceFile(file, source, options.target, true);
  host.getSourceFile = name => name === file ? unit : undefined;
  const program = ts.createProgram([file], options, host);
  if (!program.getSourceFile(file) || program.getSyntacticDiagnostics(unit).length) return null;
  const checker = program.getTypeChecker();
  const matches = [];
  function visit(node) {
    if (ts.isWithStatement(node)) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        node.expression.getText(unit) === 'parseInt' && !node.questionDotToken) {
      const start = node.expression.getStart(unit);
      const pos = unit.getLineAndCharacterOfPosition(start);
      if (pos.line + 1 === line && (offset == null || offset === pos.character) &&
          !['Number', 'parseInt'].some(name => checker.resolveName(name, node, ts.SymbolFlags.Value, false))) {
        matches.push(start);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(unit);
  if (matches.length !== 1) return null;
  return source.slice(0, matches[0]) + 'Number.' + source.slice(matches[0]);
}
