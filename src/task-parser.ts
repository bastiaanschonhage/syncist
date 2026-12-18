import { ParsedObsidianTask, TodoistPriority } from './types';

/**
 * Regex patterns for task parsing
 */
const PATTERNS = {
  // Matches markdown task: - [ ] or - [x] or * [ ] etc.
  task: /^(\s*)[-*]\s+\[([ xX])\]\s+(.*)$/,
  // Matches Todoist ID comment: <!-- todoist-id:abc123 --> (v1 IDs are alphanumeric)
  todoistId: /<!--\s*todoist-id:\s*([\w]+)\s*-->/,
  // Matches hashtags: #tag (but not #project/ prefixed)
  hashtag: /#([a-zA-Z0-9_-]+)/g,
  // Tasks plugin emoji patterns
  dueDate: /📅\s*(\d{4}-\d{2}-\d{2})/,
  scheduledDate: /⏳\s*(\d{4}-\d{2}-\d{2})/,
  startDate: /🛫\s*(\d{4}-\d{2}-\d{2})/,
  doneDate: /✅\s*(\d{4}-\d{2}-\d{2})/,
  urgentPriority: /🔺/,
  highPriority: /⏫/,
  mediumPriority: /🔼/,
  lowPriority: /🔽/,
  // Alternative text-based due date: due:YYYY-MM-DD
  textDueDate: /due:(\d{4}-\d{2}-\d{2})/i,
  // Project metadata: 📁 Project Name. The name may contain spaces (and
  // emoji), so it runs until the next metadata marker or the end of the line.
  project: /📁\s*(.+?)(?=\s+#[\w-]|\s+due:\d|\s*(?:📅|⏳|🛫|✅|🔺|⏫|🔼|🔽|<!--)|\s*$)/u,
  // Any priority emoji (used when a shorthand priority replaces it)
  anyPriorityEmoji: /[ \t]*(🔺|⏫|🔼|🔽)/gu,
};

/**
 * Shorthand metadata, typed as a separate (whitespace-delimited) word.
 * Group 1 is the preceding whitespace so a match can be removed cleanly.
 * Created per call because global regexes carry lastIndex state.
 */
const shorthandPriorityRegex = (): RegExp => /(^|\s)p([1-4])(?=\s|$)/gi;
const shorthandDateRegex = (): RegExp =>
  /(^|\s)(today|tomorrow|\d{1,2}\/\d{1,2}(?:\/\d{2}(?:\d{2})?)?)(?=\s|$)/gi;
const emojiDueDateRegex = (): RegExp => /[ \t]*(?:📅\s*|due:)\d{4}-\d{2}-\d{2}/giu;

interface ShorthandMatch<T> {
  /** Start of the match, including the preceding whitespace */
  start: number;
  /** End of the match (exclusive) */
  end: number;
  /** Whitespace preceding the token */
  leading: string;
  value: T;
}

/**
 * Find the shorthand priority (p1–p4, Todoist-style: p1 is highest) that
 * applies to this text. The last priority on the line wins, so only the last
 * pN counts, and only if no priority emoji comes after it. Earlier pN words
 * stay part of the title.
 */
function findActivePriority(text: string): ShorthandMatch<TodoistPriority> | null {
  const regex = shorthandPriorityRegex();
  let last: RegExpExecArray | null = null;
  let match;
  while ((match = regex.exec(text)) !== null) last = match;
  if (!last) return null;

  const start = last.index;
  if (lastMatchIndex(text, PATTERNS.anyPriorityEmoji) > start) return null;
  return {
    start,
    end: start + last[0].length,
    leading: last[1],
    // p1 → 4 (urgent) … p4 → 1 (normal), matching the Todoist API values
    value: 5 - parseInt(last[2], 10),
  };
}

/**
 * Find the shorthand due date (today, tomorrow, dd/mm, dd/mm/yy, dd/mm/yyyy)
 * that applies to this text: the last valid one, and only if no 📅 date comes
 * after it. Tokens that are not a real calendar date (e.g. 31/02) are skipped.
 */
function findActiveDate(text: string, today: Date = new Date()): ShorthandMatch<string> | null {
  const regex = shorthandDateRegex();
  let active: ShorthandMatch<string> | null = null;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const date = resolveShorthandDate(match[2], today);
    if (date) {
      active = { start: match.index, end: match.index + match[0].length, leading: match[1], value: date };
    }
  }
  if (!active) return null;

  if (lastMatchIndex(text, emojiDueDateRegex()) > active.start) return null;
  return active;
}

/**
 * Index of the last match of a global regex in text, or -1.
 */
function lastMatchIndex(text: string, regex: RegExp): number {
  regex.lastIndex = 0;
  let index = -1;
  let match;
  while ((match = regex.exec(text)) !== null) index = match.index;
  regex.lastIndex = 0;
  return index;
}

/**
 * Resolve a shorthand date token to YYYY-MM-DD (local time), or null if invalid.
 * A dd/mm without a year resolves to its next occurrence (today or later).
 */
function resolveShorthandDate(token: string, today: Date): string | null {
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const word = token.toLowerCase();
  if (word === 'today') return formatLocalDate(startOfToday);
  if (word === 'tomorrow') {
    return formatLocalDate(new Date(startOfToday.getFullYear(), startOfToday.getMonth(), startOfToday.getDate() + 1));
  }

  const [dayPart, monthPart, yearPart] = token.split('/');
  const day = parseInt(dayPart, 10);
  const month = parseInt(monthPart, 10);
  let year: number;
  if (yearPart === undefined) {
    year = startOfToday.getFullYear();
    if (new Date(year, month - 1, day) < startOfToday) year++;
  } else {
    year = parseInt(yearPart, 10) + (yearPart.length === 2 ? 2000 : 0);
  }

  // Reject overflowing dates (Date rolls 31/02 over to March)
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return formatLocalDate(date);
}

function formatLocalDate(date: Date): string {
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${mm}-${dd}`;
}

/**
 * Replace a shorthand match, keeping its leading whitespace unless the
 * replacement is empty (then the whole match is removed).
 */
function replaceMatch<T>(text: string, match: ShorthandMatch<T>, replacement: string): string {
  const insert = replacement ? `${match.leading}${replacement}` : '';
  return text.slice(0, match.start) + insert + text.slice(match.end);
}

/**
 * A shorthand token that will be converted on sync, for editor highlighting.
 */
export interface ShorthandSpan {
  /** Start of the token itself (without preceding whitespace) */
  start: number;
  end: number;
  /** Human readable meaning, e.g. "Priority p1" or "Due 2026-10-01" */
  label: string;
}

/**
 * Find the shorthand tokens in a line that a sync would convert.
 */
export function findShorthandSpans(line: string, today: Date = new Date()): ShorthandSpan[] {
  const spans: ShorthandSpan[] = [];
  const priority = findActivePriority(line);
  if (priority) {
    spans.push({
      start: priority.start + priority.leading.length,
      end: priority.end,
      label: `Priority p${5 - priority.value}`,
    });
  }
  const date = findActiveDate(line, today);
  if (date) {
    spans.push({ start: date.start + date.leading.length, end: date.end, label: `Due ${date.value}` });
  }
  return spans.sort((x, y) => x.start - y.start);
}

/**
 * Compute indentation level from leading whitespace.
 * Tabs count as one level each (Obsidian default); spaces use 2-per-level.
 * Mixed indentation is handled character by character.
 */
function getIndentLevel(line: string): number {
  const leading = line.match(/^(\s*)/)?.[1] ?? '';
  let level = 0;
  let i = 0;
  while (i < leading.length) {
    if (leading[i] === '\t') {
      level++;
      i++;
    } else if (leading[i] === ' ') {
      // Count a run of spaces, 2 per level
      let spaces = 0;
      while (i < leading.length && leading[i] === ' ') {
        spaces++;
        i++;
      }
      level += Math.floor(spaces / 2);
    } else {
      // Skip non-breaking spaces and other unicode whitespace
      i++;
    }
  }
  return level;
}

/**
 * Parse a single line to extract task information.
 * If requireSyncTag is false, the task is treated as a subtask inheriting sync from its parent.
 */
export function parseTaskLine(
  line: string,
  lineNumber: number,
  filePath: string,
  syncTag: string,
  lastModified: number,
  requireSyncTag = true,
  parseShorthand = true
): ParsedObsidianTask | null {
  const match = line.match(PATTERNS.task);
  if (!match) return null;

  const [, , checkbox, taskContent] = match;
  const isCompleted = checkbox.toLowerCase() === 'x';

  const syncTagPattern = new RegExp(escapeRegex(syncTag), 'i');
  const hasSyncTag = syncTagPattern.test(taskContent);

  if (requireSyncTag && !hasSyncTag) {
    return null;
  }

  const todoistIdMatch = taskContent.match(PATTERNS.todoistId);
  const todoistId = todoistIdMatch ? todoistIdMatch[1] : null;

  const dueDate = extractDueDate(taskContent, parseShorthand);
  const priority = extractPriority(taskContent, parseShorthand);
  const labels = extractLabels(taskContent, syncTag);
  const content = cleanTaskContent(taskContent, syncTag, parseShorthand);
  const indentLevel = getIndentLevel(line);
  const projectName = extractProjectName(parseShorthand ? stripActiveShorthand(taskContent) : taskContent);

  return {
    originalLine: line,
    lineNumber,
    filePath,
    content,
    isCompleted,
    todoistId,
    parentId: null,
    parentLineNumber: null,
    indentLevel,
    dueDate,
    priority,
    labels,
    description: '',
    projectId: null,
    projectName,
    lastModified,
  };
}

/**
 * Extract project name from 📁 emoji metadata
 */
function extractProjectName(content: string): string | null {
  const match = content.match(PATTERNS.project);
  return match ? match[1] : null;
}

/**
 * Extract due date from task content. Shorthand (today, dd/mm, …) takes
 * precedence over emoji dates, so typing a new date overrides the old one.
 */
function extractDueDate(content: string, parseShorthand: boolean): string | null {
  if (parseShorthand) {
    const shorthand = findActiveDate(content);
    if (shorthand) return shorthand.value;
  }

  const emojiMatch = content.match(PATTERNS.dueDate);
  if (emojiMatch) return emojiMatch[1];

  const scheduledMatch = content.match(PATTERNS.scheduledDate);
  if (scheduledMatch) return scheduledMatch[1];

  const textMatch = content.match(PATTERNS.textDueDate);
  if (textMatch) return textMatch[1];

  return null;
}

/**
 * Extract priority from task content. Shorthand (p1–p4) takes precedence
 * over the Tasks plugin emoji format.
 */
function extractPriority(content: string, parseShorthand: boolean): TodoistPriority {
  if (parseShorthand) {
    const shorthand = findActivePriority(content);
    if (shorthand) return shorthand.value;
  }
  if (PATTERNS.urgentPriority.test(content)) {
    return TodoistPriority.HIGH;
  }
  if (PATTERNS.highPriority.test(content)) {
    return TodoistPriority.MEDIUM;
  }
  if (PATTERNS.mediumPriority.test(content)) {
    return TodoistPriority.LOW;
  }
  if (PATTERNS.lowPriority.test(content)) {
    return TodoistPriority.NONE;
  }
  return TodoistPriority.NONE;
}

/**
 * Extract labels from hashtags (excluding sync tag)
 */
function extractLabels(content: string, syncTag: string): string[] {
  const labels: string[] = [];
  const syncTagName = syncTag.replace(/^#/, '').toLowerCase();
  
  let match;
  while ((match = PATTERNS.hashtag.exec(content)) !== null) {
    // Preserve original case so Todoist label names are matched exactly.
    const tag = match[1];
    if (tag.toLowerCase() !== syncTagName) {
      labels.push(tag);
    }
  }
  
  PATTERNS.hashtag.lastIndex = 0;
  
  return labels;
}

/**
 * Clean task content by removing metadata, keeping only the task description
 */
function cleanTaskContent(content: string, syncTag: string, parseShorthand: boolean): string {
  let cleaned = content;

  if (parseShorthand) {
    cleaned = stripActiveShorthand(cleaned);
  }

  cleaned = cleaned.replace(/<!--\s*todoist-id:\s*[\w]+\s*-->/g, '');

  const syncTagPattern = new RegExp(escapeRegex(syncTag), 'gi');
  cleaned = cleaned.replace(syncTagPattern, '');

  cleaned = cleaned.replace(PATTERNS.dueDate, '');
  cleaned = cleaned.replace(PATTERNS.scheduledDate, '');
  cleaned = cleaned.replace(PATTERNS.startDate, '');
  cleaned = cleaned.replace(PATTERNS.doneDate, '');
  cleaned = cleaned.replace(PATTERNS.urgentPriority, '');
  cleaned = cleaned.replace(PATTERNS.highPriority, '');
  cleaned = cleaned.replace(PATTERNS.mediumPriority, '');
  cleaned = cleaned.replace(PATTERNS.lowPriority, '');

  cleaned = cleaned.replace(PATTERNS.textDueDate, '');

  // Remove project metadata
  cleaned = cleaned.replace(PATTERNS.project, '');

  // Remove all remaining hashtag labels (they are synced as Todoist labels,
  // not part of the task title). Use a fresh regex to avoid lastIndex issues
  // with the shared global PATTERNS.hashtag.
  cleaned = cleaned.replace(/#[a-zA-Z0-9_-]+/g, '');

  cleaned = cleaned.replace(/\s+/g, ' ').trim();

  return cleaned;
}

/**
 * Remove the shorthand priority and date that apply to this text (they are
 * metadata, not part of the title or a project name).
 */
function stripActiveShorthand(text: string): string {
  let result = text;
  const priority = findActivePriority(result);
  if (priority) result = replaceMatch(result, priority, '');
  const date = findActiveDate(result);
  if (date) result = replaceMatch(result, date, '');
  return result;
}

/**
 * Whether a task line carries the sync tag itself (rather than inheriting
 * sync from a parent task).
 */
export function lineHasSyncTag(line: string, syncTag: string): boolean {
  return new RegExp(escapeRegex(syncTag), 'i').test(line);
}

/**
 * Escape special regex characters in a string
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface BuildTaskLineOptions {
  /** Leading whitespace to use; defaults to one tab per indent level */
  indent?: string;
  /** Whether to write the sync tag; defaults to top-level tasks only */
  includeSyncTag?: boolean;
}

/**
 * Build an Obsidian task line from parsed task data.
 * By default only top-level tasks (indentLevel === 0) get the sync tag, as
 * subtasks inherit sync from their parent. When rewriting an existing line,
 * pass includeSyncTag so an indented task that carries its own tag keeps it.
 */
export function buildTaskLine(
  task: ParsedObsidianTask,
  syncTag: string,
  options: BuildTaskLineOptions = {}
): string {
  const indent = options.indent ?? '\t'.repeat(task.indentLevel);
  const checkbox = task.isCompleted ? '[x]' : '[ ]';
  let line = `${indent}- ${checkbox} ${task.content}`;

  if (options.includeSyncTag ?? task.indentLevel === 0) {
    line += ` ${syncTag}`;
  }

  for (const label of task.labels) {
    line += ` #${label}`;
  }

  if (task.projectName) {
    line += ` 📁 ${task.projectName}`;
  }

  if (task.priority === TodoistPriority.HIGH) {
    line += ' 🔺';
  } else if (task.priority === TodoistPriority.MEDIUM) {
    line += ' ⏫';
  } else if (task.priority === TodoistPriority.LOW) {
    line += ' 🔼';
  } else if (findActivePriority(task.content)) {
    // A pN word in the title would otherwise be read as the priority
    line += ' 🔽';
  }

  if (task.dueDate) {
    line += ` 📅 ${task.dueDate}`;
  }

  if (task.todoistId) {
    line += ` <!-- todoist-id:${task.todoistId} -->`;
  }

  return line;
}

/**
 * Rewrite shorthand metadata in a task line to the canonical emoji format:
 * `p1` → `🔺`, `tomorrow` → `📅 2026-01-02`, etc. Only the shorthand that
 * applies (the last on the line, see findActivePriority / findActiveDate) is
 * converted, and it replaces any earlier priority emoji or due date. Relative
 * dates must be pinned this way, or "today" would mean a new date every day.
 */
export function normalizeShorthand(line: string, today: Date = new Date()): string {
  let result = line;

  if (findActivePriority(result)) {
    result = result.replace(PATTERNS.anyPriorityEmoji, '');
    const priority = findActivePriority(result);
    if (priority) {
      // p4 is written as 🔽 rather than nothing, so an earlier pN word in the
      // title doesn't become the active priority on the next sync
      const emoji = priorityToEmoji(priority.value) || '🔽';
      result = replaceMatch(result, priority, emoji);
    }
  }

  if (findActiveDate(result, today)) {
    result = result.replace(emojiDueDateRegex(), '');
    const date = findActiveDate(result, today);
    if (date) result = replaceMatch(result, date, `📅 ${date.value}`);
  }

  return result;
}

/**
 * Update an existing task line with new Todoist ID
 */
export function addTodoistIdToLine(line: string, todoistId: string): string {
  // Preserve leading whitespace (indentation) — only trim the trailing end
  const leadingWhitespace = line.match(/^(\s*)/)?.[1] ?? '';
  const stripped = line.replace(/<!--\s*todoist-id:\s*[\w]+\s*-->/g, '').trimEnd();
  const withoutLeading = stripped.trimStart();
  const updated = `${leadingWhitespace}${withoutLeading} <!-- todoist-id:${todoistId} -->`;
  return updated;
}

/**
 * Update task completion status in a line
 */
export function updateTaskCompletion(line: string, isCompleted: boolean): string {
  if (isCompleted) {
    return line.replace(/\[\s\]/, '[x]');
  } else {
    return line.replace(/\[[xX]\]/, '[ ]');
  }
}

/**
 * Parse all tasks from file content, including subtask hierarchy.
 * Subtasks inherit sync from their parent -- they don't need the sync tag.
 */
export function parseTasksFromContent(
  content: string,
  filePath: string,
  syncTag: string,
  lastModified: number,
  parseShorthand = true
): ParsedObsidianTask[] {
  const lines = content.split('\n');
  const tasks: ParsedObsidianTask[] = [];

  // Stack tracks parent tasks at each indent level: [indentLevel, task]
  const parentStack: { indentLevel: number; task: ParsedObsidianTask }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineIndent = getIndentLevel(line);

    // First, try parsing as a tagged task (has the sync tag itself)
    let task = parseTaskLine(line, i, filePath, syncTag, lastModified, true, parseShorthand);

    if (task) {
      // Pop stack entries at same or deeper indent (new top-level or sibling)
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indentLevel >= lineIndent) {
        parentStack.pop();
      }

      // If there's a parent on the stack, this tagged task is also a child
      if (parentStack.length > 0) {
        const parent = parentStack[parentStack.length - 1].task;
        task.parentId = parent.todoistId;
        task.parentLineNumber = parent.lineNumber;
      }

      const description = extractDescription(lines, i);
      task.description = description;
      tasks.push(task);

      parentStack.push({ indentLevel: lineIndent, task });
      continue;
    }

    // If it's not a tagged task, check if it's a subtask of a synced parent
    if (parentStack.length > 0) {
      // Pop stack entries at same or deeper indent
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indentLevel >= lineIndent) {
        parentStack.pop();
      }

      if (parentStack.length > 0) {
        // Parse without requiring the sync tag (subtask inherits)
        task = parseTaskLine(line, i, filePath, syncTag, lastModified, false, parseShorthand);

        if (task) {
          const parent = parentStack[parentStack.length - 1].task;
          task.parentId = parent.todoistId;
          task.parentLineNumber = parent.lineNumber;

          const description = extractDescription(lines, i);
          task.description = description;
          tasks.push(task);

          parentStack.push({ indentLevel: lineIndent, task });
          continue;
        }
      }
    }

    // Any other non-blank line (a plain bullet, heading or text) closes the
    // tasks at its indentation or deeper: a task below it belongs to that
    // line, not to an earlier synced task. Deeper lines (a task's description)
    // keep the parent open.
    if (line.trim() !== '' && !PATTERNS.task.test(line)) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indentLevel >= lineIndent) {
        parentStack.pop();
      }
    }
  }

  return tasks;
}

/**
 * Extract description from indented lines following a task (stops at subtask lines)
 */
function extractDescription(lines: string[], taskIndex: number): string {
  const taskLine = lines[taskIndex];
  const taskIndent = taskLine.match(/^(\s*)/)?.[1].length ?? 0;
  const descriptionLines: string[] = [];

  for (let i = taskIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    const lineIndent = line.match(/^(\s*)/)?.[1].length ?? 0;

    if (line.trim() && lineIndent <= taskIndent) {
      break;
    }

    // Stop at subtask lines
    if (PATTERNS.task.test(line)) {
      break;
    }

    if (line.trim()) {
      descriptionLines.push(line.trim());
    }
  }

  return descriptionLines.join('\n');
}

/**
 * Generate a content hash for change detection
 */
export function generateContentHash(task: ParsedObsidianTask): string {
  // Only hash user-editable fields: content, completion, due date, priority,
  // and labels. Structural fields (parentId, projectId) are excluded because
  // they differ between the Obsidian and Todoist representations and would
  // cause false positives in change detection.
  const sortedLabels = [...task.labels].sort().join(',');
  const data = `${task.content}|${task.isCompleted}|${task.dueDate ?? ''}|${task.priority}|${sortedLabels}`;
  let hash = 0;
  for (let i = 0; i < data.length; i++) {
    const char = data.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return hash.toString(16);
}

/**
 * Convert Todoist task priority to emoji
 */
export function priorityToEmoji(priority: TodoistPriority): string {
  switch (priority) {
    case TodoistPriority.HIGH:
      return '🔺';
    case TodoistPriority.MEDIUM:
      return '⏫';
    case TodoistPriority.LOW:
      return '🔼';
    default:
      return '';
  }
}
