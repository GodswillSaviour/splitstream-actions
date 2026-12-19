import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseAllDocuments } from 'yaml';

const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', 'target', 'dist', 'coverage']);

export function collectMarkdownFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(resolve(directory, entry.name));
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
        files.push(resolve(directory, entry.name));
      }
    }
  };
  visit(root);
  return files.sort();
}

function stripCode(markdown) {
  let fence;
  return markdown.split('\n').map((line) => {
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence === undefined && opening !== null) {
      fence = { character: opening[1][0], length: opening[1].length };
      return '';
    }
    if (
      fence !== undefined &&
      new RegExp(`^ {0,3}${fence.character}{${fence.length},}\\s*$`).test(line)
    ) {
      fence = undefined;
      return '';
    }
    return fence === undefined ? line.replace(/`[^`]*`/g, '') : '';
  });
}

function relativeLinkTargets(markdown) {
  const targets = [];
  const inlineLink = /!?\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))/g;
  const referenceLink = /^\s*\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/gm;
  for (const expression of [inlineLink, referenceLink]) {
    let match;
    while ((match = expression.exec(markdown)) !== null) {
      targets.push({
        target: match[1] ?? match[2],
        offset: match.index,
      });
    }
  }
  return targets;
}

export function checkRelativeLinks(root) {
  const errors = [];
  for (const file of collectMarkdownFiles(root)) {
    const markdown = stripCode(readFileSync(file, 'utf8')).join('\n');
    for (const { target, offset } of relativeLinkTargets(markdown)) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#)/i.test(target)) continue;
      const path = target.split(/[?#]/, 1)[0];
      if (path === '') continue;

      let decodedPath;
      try {
        decodedPath = decodeURIComponent(path);
      } catch {
        errors.push(`${relative(root, file)}:${markdown.slice(0, offset).split('\n').length}: invalid link encoding '${target}'`);
        continue;
      }
      if (!existsSync(resolve(dirname(file), decodedPath))) {
        errors.push(`${relative(root, file)}:${markdown.slice(0, offset).split('\n').length}: broken relative link '${target}'`);
      }
    }
  }
  return errors;
}

export function checkFencedExamples(root) {
  const errors = [];
  for (const file of collectMarkdownFiles(root)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    let fence;
    let block = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (fence === undefined) {
        const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
        if (opening === null) continue;
        const language = opening[2].trim().split(/\s+/, 1)[0].toLowerCase();
        if (!['json', 'yaml', 'yml'].includes(language)) continue;
        fence = { character: opening[1][0], length: opening[1].length, language, line: index + 1 };
        block = [];
        continue;
      }

      if (new RegExp(`^ {0,3}${fence.character}{${fence.length},}\\s*$`).test(line)) {
        const source = block.join('\n');
        const location = `${relative(root, file)}:${fence.line}`;
        if (fence.language === 'json') {
          try {
            JSON.parse(source);
          } catch (error) {
            errors.push(`${location}: invalid JSON example: ${error.message}`);
          }
        } else {
          const documents = parseAllDocuments(source);
          for (const error of documents.flatMap((document) => document.errors)) {
            errors.push(`${location}: invalid YAML example: ${error.message}`);
          }
        }
        fence = undefined;
        block = [];
        continue;
      }
      block.push(line);
    }
    if (fence !== undefined) {
      errors.push(`${relative(root, file)}:${fence.line}: unclosed ${fence.language.toUpperCase()} fenced example`);
    }
  }
  return errors;
}

function main() {
  const root = resolve(process.argv[2] ?? process.cwd());
  const errors = [...checkRelativeLinks(root), ...checkFencedExamples(root)];
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    console.error(`documentation checks failed: ${errors.length} issue(s)`);
    process.exitCode = 1;
    return;
  }
  console.log('documentation checks passed: relative links and fenced JSON/YAML examples are valid');
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
