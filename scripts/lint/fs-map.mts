import { statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuleTester } from 'oxlint/plugins-dev';

type Rule = Parameters<RuleTester['run']>[1];
type MappingOptions = {
  fromDir: string;
  toDir: string;
  fromSuffix: string;
  toSuffixes: string[];
};
type MappingRole = 'from' | 'to';
type MappingFile = {
  role: MappingRole;
  file: string;
};
type Plugin = {
  meta: { name: string };
  rules: Record<string, Rule>;
};

const SUPPORTED_EXTENSIONS = [
  'js',
  'jsx',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'mts',
  'cts'
];
const EXTENSION_PATTERN = SUPPORTED_EXTENSIONS.join('|');
const FILE_SUFFIX_PATTERN = `^\\.(?:[\\w-]+\\.)*(?:${EXTENSION_PATTERN})$`;
const PARENT_DIRECTORY = '..';
const PARENT_DIRECTORY_PREFIX = `${PARENT_DIRECTORY}${sep}`;
const MISSING_OPTIONS_MESSAGE =
  'Configure router/fs-map with fromDir, toDir, fromSuffix, and toSuffixes.';

const rootUrl = new URL('../../', import.meta.url);
const root = fileURLToPath(rootUrl);

const fromDirSchema = {
  type: 'string',
  minLength: 1,
  description: 'Directory to map from, relative to the repository root.'
} as const;

const toDirSchema = {
  type: 'string',
  minLength: 1,
  description: 'Directory to map to, preserving the relative file path.'
} as const;

const fromSuffixSchema = {
  type: 'string',
  pattern: FILE_SUFFIX_PATTERN,
  description:
    'Filename suffix ending in a supported JavaScript or TypeScript extension.'
} as const;

const toSuffixSchema = {
  type: 'string',
  pattern: FILE_SUFFIX_PATTERN,
  description:
    'Filename suffix ending in a supported JavaScript or TypeScript extension.'
} as const;

const toSuffixesSchema = {
  type: 'array',
  items: toSuffixSchema,
  minItems: 1,
  uniqueItems: true,
  description:
    'Replacement JavaScript or TypeScript suffixes; exactly one file must exist.'
} as const;

const optionProperties = {
  fromDir: fromDirSchema,
  toDir: toDirSchema,
  fromSuffix: fromSuffixSchema,
  toSuffixes: toSuffixesSchema
};
const requiredOptions = ['fromDir', 'toDir', 'fromSuffix', 'toSuffixes'];
const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  required: requiredOptions,
  properties: optionProperties
} as const;
const schemaItems = [optionsSchema];
const schema = {
  type: 'array',
  minItems: 1,
  maxItems: 1,
  items: schemaItems
} as const;
const meta = { schema };

const fsMap: Rule = {
  meta,
  create(context) {
    const [options] = context.options as [MappingOptions?];
    if (!options) throw new Error(MISSING_OPTIONS_MESSAGE);
    const visitor = {
      Program(node: typeof context.sourceCode.ast) {
        const message = getMappingMessage(context.filename, options);
        if (!message) return;
        context.report({ node, message });
      }
    };
    return visitor;
  }
};

const pluginMeta = { name: 'router' };
const rules: Record<string, Rule> = { 'fs-map': fsMap };
const plugin: Plugin = { meta: pluginMeta, rules };

export default plugin;

function getMappingMessage(filename: string, options: MappingOptions) {
  const mapping = getMappingFile(filename, options);
  if (!mapping) return;
  const isToFile = mapping.role === 'to';
  if (isToFile) {
    const message = getFromMessage(mapping.file, options);
    return message;
  }
  const message = getToMessage(mapping.file, options);
  return message;
}

function getToMessage(fromFile: string, options: MappingOptions) {
  const fromName = fromFile.slice(0, -options.fromSuffix.length);
  const toBase = resolve(root, options.toDir, fromName);
  const files = options.toSuffixes.map((suffix) => toBase + suffix);
  const matchingFiles = getMatchingFiles(files, 'to', options);
  const hasOneMatch = matchingFiles.length === 1;
  if (hasOneMatch) return;

  const relativeFiles = files.map((file) => relative(root, file));
  const candidates = relativeFiles.join(' or ');
  const message = `Expected exactly one matching file: ${candidates}.`;
  return message;
}

function getFromMessage(toFile: string, options: MappingOptions) {
  const matchingSuffixes = options.toSuffixes.filter((suffix) =>
    toFile.endsWith(suffix)
  );
  const files = matchingSuffixes.map((suffix) => {
    const fromName = toFile.slice(0, -suffix.length) + options.fromSuffix;
    const file = resolve(root, options.fromDir, fromName);
    return file;
  });
  const matchingFiles = getMatchingFiles(files, 'from', options);
  const hasOneMatch = matchingFiles.length === 1;
  if (hasOneMatch) return;

  const suffixes = options.toSuffixes.join(' or ');
  const message = `Expected exactly one file in ${options.fromDir} for ${toFile} using ${suffixes}.`;
  return message;
}

function getMatchingFiles(
  files: string[],
  role: MappingRole,
  options: MappingOptions
) {
  const matchingFiles = files.filter((filename) => {
    const mapping = getMappingFile(filename, options);
    const matchesRole = mapping?.role === role;
    const matchesFile = matchesRole && isFile(filename);
    return matchesFile;
  });
  return matchingFiles;
}

function getMappingFile(
  filename: string,
  options: MappingOptions
): MappingFile | undefined {
  const fromFile = getRelativeFile(filename, options.fromDir);
  const toFile = getRelativeFile(filename, options.toDir);
  const isToFile =
    toFile !== undefined && isDestinationFile(fromFile, toFile, options);
  if (isToFile) {
    const mapping: MappingFile = { role: 'to', file: toFile };
    return mapping;
  }

  if (!fromFile) return;
  const matchesFromSuffix = fromFile.endsWith(options.fromSuffix);
  if (!matchesFromSuffix) return;
  const mapping: MappingFile = { role: 'from', file: fromFile };
  return mapping;
}

function isDestinationFile(
  fromFile: string | undefined,
  toFile: string,
  options: MappingOptions
) {
  if (!fromFile) return true;
  const isSameDirectory = fromFile === toFile;
  if (isSameDirectory) {
    const isToFile = isColocatedDestination(toFile, options);
    return isToFile;
  }
  const isToFile = toFile.length < fromFile.length;
  return isToFile;
}

function isColocatedDestination(file: string, options: MappingOptions) {
  const matchesFromSuffix = file.endsWith(options.fromSuffix);
  const isToFile = options.toSuffixes.some((suffix) => {
    const matchesToSuffix = file.endsWith(suffix);
    const isAtLeastAsSpecific = suffix.length >= options.fromSuffix.length;
    const hasPriority = !matchesFromSuffix || isAtLeastAsSpecific;
    const matchesDestination = matchesToSuffix && hasPriority;
    return matchesDestination;
  });
  return isToFile;
}

function getRelativeFile(filename: string, directory: string) {
  const directoryPath = resolve(root, directory);
  const file = relative(directoryPath, filename);
  const isOutsideDirectory =
    file === PARENT_DIRECTORY ||
    file.startsWith(PARENT_DIRECTORY_PREFIX) ||
    isAbsolute(file);
  if (isOutsideDirectory) return;
  return file;
}

function isFile(filename: string) {
  const stats = statSync(filename, { throwIfNoEntry: false });
  const fileExists = stats?.isFile() ?? false;
  return fileExists;
}
