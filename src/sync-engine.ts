import { App, TFile } from 'obsidian';
import { TodoistService } from './todoist-service';
import {
  parseTasksFromContent,
  buildTaskLine,
  addTodoistIdToLine,
  updateTaskCompletion,
  generateContentHash,
  normalizeShorthand,
  parseTaskLine,
  lineHasSyncTag,
} from './task-parser';
import {
  ParsedObsidianTask,
  SyncState,
  SyncResult,
  SyncConflict,
  TodoistSyncSettings,
  TodoistPriority,
  TodoistTask,
} from './types';

/**
 * Core sync engine for bidirectional Todoist <-> Obsidian sync
 */
export class SyncEngine {
  private app: App;
  private todoistService: TodoistService;
  private settings: TodoistSyncSettings;
  private syncState: SyncState;
  private isSyncing = false;
  private pendingConflicts: SyncConflict[] = [];

  constructor(
    app: App,
    todoistService: TodoistService,
    settings: TodoistSyncSettings,
    syncState: SyncState
  ) {
    this.app = app;
    this.todoistService = todoistService;
    this.settings = settings;
    this.syncState = syncState;
  }

  updateSettings(settings: TodoistSyncSettings): void {
    this.settings = settings;
  }

  updateSyncState(syncState: SyncState): void {
    this.syncState = syncState;
  }

  /**
   * Resolve the display project name for a Todoist task.
   * Returns null when the task is in the configured default project (or inbox
   * when no default is set) so that 📁 is not written to the task line.
   */
  private resolveProjectName(projectId: string): string | null {
    if (this.settings.defaultProjectId) {
      if (projectId === this.settings.defaultProjectId) return null;
    } else {
      if (this.todoistService.isInboxProject(projectId)) return null;
    }
    return this.todoistService.getProjectName(projectId) ?? null;
  }

  /**
   * Build a Todoist task description with a clickable source link back to the
   * Obsidian note. The link uses the obsidian:// URI scheme so clicking in
   * Todoist opens the note directly in the Obsidian app.
   */
  private buildDescriptionWithSource(filePath: string, existingDescription?: string): string {
    const noteRef = filePath.replace(/\.md$/i, '');
    const vault = encodeURIComponent(this.app.vault.getName());
    const file = encodeURIComponent(noteRef);
    const sourceLine = `Source: [${noteRef}](obsidian://open?vault=${vault}&file=${file})`;
    if (existingDescription && existingDescription.trim().length > 0) {
      return `${sourceLine}\n\n${existingDescription}`;
    }
    return sourceLine;
  }

  /**
   * Whether the Obsidian task's project (📁, or the default project when it
   * has none) differs from the task's project in Todoist. Subtasks always
   * share their parent's project in Todoist, so they are not compared.
   */
  private projectDiffers(obsidianTask: ParsedObsidianTask, todoistTask: TodoistTask): boolean {
    if (todoistTask.parentId) return false;
    const expectedProjectId = obsidianTask.projectName
      ? this.todoistService.getProjectIdByName(obsidianTask.projectName)
      : this.settings.defaultProjectId || this.todoistService.getInboxProjectId();
    return expectedProjectId !== todoistTask.projectId;
  }

  getSyncState(): SyncState {
    return this.syncState;
  }

  isCurrentlySyncing(): boolean {
    return this.isSyncing;
  }

  /**
   * Perform a full bidirectional sync
   */
  async performSync(): Promise<SyncResult> {
    if (this.isSyncing) {
      console.debug('Todoist Sync: Already in progress, skipping...');
      return { created: 0, updated: 0, completed: 0, conflicts: 0, errors: ['Sync already in progress'] };
    }

    if (!this.todoistService.isInitialized()) {
      console.debug('Todoist Sync: API not configured');
      return { created: 0, updated: 0, completed: 0, conflicts: 0, errors: ['Todoist API not configured'] };
    }

    this.isSyncing = true;
    const result: SyncResult = { created: 0, updated: 0, completed: 0, conflicts: 0, errors: [] };

    try {
      console.debug('Todoist Sync: Starting sync...');

      // Ensure project cache is populated for project name lookups
      await this.todoistService.ensureProjectCache();

      console.debug('Todoist Sync: Fetching Todoist tasks...');
      let todoistTasks: TodoistTask[] = [];
      try {
        todoistTasks = await this.todoistService.getTasks();
        console.debug(`Todoist Sync: Found ${todoistTasks.length} tasks in Todoist`);
      } catch (error) {
        console.error('Todoist Sync: Failed to fetch Todoist tasks:', error);
        result.errors.push(`Failed to fetch Todoist tasks: ${error}`);
        this.isSyncing = false;
        return result;
      }

      const todoistTaskMap = new Map<string, TodoistTask>();
      for (const task of todoistTasks) {
        todoistTaskMap.set(task.id, task);
      }

      console.debug('Todoist Sync: Scanning vault for tasks...');
      const obsidianTasks = await this.getAllObsidianTasks();
      console.debug(`Todoist Sync: Found ${obsidianTasks.length} tasks with ${this.settings.syncTag} tag`);

      if (this.settings.parseShorthand) {
        await this.normalizeShorthandLines(obsidianTasks);
      }

      const syncedObsidianTasks = new Map<string, ParsedObsidianTask>();
      const newObsidianTasks: ParsedObsidianTask[] = [];

      for (const task of obsidianTasks) {
        if (task.todoistId) {
          syncedObsidianTasks.set(task.todoistId, task);
        } else {
          newObsidianTasks.push(task);
        }
      }

      console.debug(`Todoist Sync: ${newObsidianTasks.length} new tasks to create, ${syncedObsidianTasks.size} existing tasks to sync`);

      // Sort new tasks: parents first (lower indentLevel), then children.
      // This ensures parent Todoist IDs are available when creating subtasks.
      const sortedNewTasks = [...newObsidianTasks].sort((a, b) => a.indentLevel - b.indentLevel);

      // Todoist IDs by "filePath:lineNumber", so a subtask can find its
      // parent's ID, including a parent that is created in this same sync.
      const taskIdsByLine = new Map<string, string>();
      for (const task of obsidianTasks) {
        if (task.todoistId) taskIdsByLine.set(`${task.filePath}:${task.lineNumber}`, task.todoistId);
      }
      // Also track the IDs themselves so the stale-entry cleanup below does not
      // remove entries that were just added in this sync cycle.
      const newlyCreatedIds = new Set<string>();

      for (let i = 0; i < sortedNewTasks.length; i++) {
        await new Promise(resolve => window.setTimeout(resolve, 0));
        const task = sortedNewTasks[i];
        try {
          // A subtask needs its parent's Todoist ID. If the parent has none
          // (its creation failed), wait for a later sync rather than creating
          // the subtask as a separate top-level task.
          let parentId: string | null = null;
          if (task.parentLineNumber !== null) {
            parentId = taskIdsByLine.get(`${task.filePath}:${task.parentLineNumber}`) ?? null;
            if (!parentId) {
              console.debug(`Todoist Sync: Skipping "${task.content}" until its parent task is synced`);
              continue;
            }
          }

          console.debug(`Todoist Sync: Creating task ${i + 1}/${sortedNewTasks.length}: "${task.content}" (parent: ${parentId ?? 'none'})`);
          const todoistTask = await this.createTodoistTaskWithParent(task, parentId);
          taskIdsByLine.set(`${task.filePath}:${task.lineNumber}`, todoistTask.id);
          newlyCreatedIds.add(todoistTask.id);
          result.created++;
        } catch (error) {
          result.errors.push(`Failed to create task: ${task.content} - ${error}`);
          console.error('Todoist Sync: Failed to create task:', error);
        }
      }

      // Sync existing tasks
      const syncEntries = [...syncedObsidianTasks.entries()];
      for (let i = 0; i < syncEntries.length; i++) {
        await new Promise(resolve => window.setTimeout(resolve, 0));
        const [todoistId, obsidianTask] = syncEntries[i];
        const todoistTask = todoistTaskMap.get(todoistId);

        if (!todoistTask) {
          if (obsidianTask.isCompleted) {
            // Completed on both sides: nothing to write, just stop tracking it
            delete this.syncState.tasks[todoistId];
            continue;
          }
          try {
            console.debug(`Todoist Sync: Task ${todoistId} not found in Todoist, marking completed`);
            await this.markObsidianTaskCompleted(obsidianTask);
            result.completed++;
            delete this.syncState.tasks[todoistId];
          } catch (error) {
            result.errors.push(`Failed to mark task completed: ${obsidianTask.content}`);
            console.error('Todoist Sync: Failed to mark task completed:', error);
          }
          continue;
        }

        try {
          const syncResult = await this.syncExistingTask(obsidianTask, todoistTask);
          if (syncResult === 'updated') result.updated++;
          if (syncResult === 'conflict') result.conflicts++;
          if (syncResult === 'completed') result.completed++;
        } catch (error) {
          result.errors.push(`Failed to sync task: ${obsidianTask.content} - ${error}`);
          console.error('Todoist Sync: Failed to sync existing task:', error);
        }

        if ((i + 1) % 25 === 0 || i === syncEntries.length - 1) {
          console.debug(`Todoist Sync: Synced ${i + 1}/${syncEntries.length} existing tasks`);
        }
      }

      // Clean up sync state for any entry no longer present in Obsidian.
      // This covers tasks whose file was renamed, moved, or deleted, as well
      // as task lines that were manually removed. The Todoist task is left
      // untouched; only the local tracking entry is removed.
      // Entries created during THIS sync cycle are excluded — they were added
      // after the vault scan and therefore won't be in syncedObsidianTasks yet.
      for (const todoistId of Object.keys(this.syncState.tasks)) {
        if (!syncedObsidianTasks.has(todoistId) && !newlyCreatedIds.has(todoistId)) {
          console.debug(`Todoist Sync: Removing stale sync state entry for ${todoistId}`);
          delete this.syncState.tasks[todoistId];
        }
      }

      this.syncState.lastFullSync = Date.now();
      console.debug('Todoist Sync: Completed!', result);

    } catch (error) {
      result.errors.push(`Sync failed: ${error}`);
      console.error('Todoist Sync: Sync failed with error:', error);
    } finally {
      this.isSyncing = false;
    }

    return result;
  }

  /**
   * Get all tasks from all markdown files in the vault
   */
  private async getAllObsidianTasks(): Promise<ParsedObsidianTask[]> {
    const tasks: ParsedObsidianTask[] = [];
    const files = this.app.vault.getMarkdownFiles();
    console.debug(`Todoist Sync: Vault has ${files.length} markdown files`);

    for (let i = 0; i < files.length; i++) {
      // Yield every file to keep UI responsive
      await new Promise(resolve => window.setTimeout(resolve, 0));

      const file = files[i];
      try {
        const content = await this.app.vault.cachedRead(file);
        const fileTasks = parseTasksFromContent(
          content,
          file.path,
          this.settings.syncTag,
          file.stat.mtime,
          this.settings.parseShorthand
        );
        tasks.push(...fileTasks);
      } catch (error) {
        console.error(`Failed to read file ${file.path}:`, error);
      }
    }

    console.debug(`Todoist Sync: Scan complete — ${files.length} files, ${tasks.length} tasks found`);
    return tasks;
  }

  /**
   * Rewrite shorthand metadata (p1, today, dd/mm, …) in task lines to the
   * emoji format. The parsed tasks already hold the resolved values; this
   * pins them in the note so relative dates don't shift on later syncs.
   */
  private async normalizeShorthandLines(tasks: ParsedObsidianTask[]): Promise<void> {
    const tasksByFile = new Map<string, ParsedObsidianTask[]>();
    for (const task of tasks) {
      if (normalizeShorthand(task.originalLine) === task.originalLine) continue;
      const fileTasks = tasksByFile.get(task.filePath) ?? [];
      fileTasks.push(task);
      tasksByFile.set(task.filePath, fileTasks);
    }

    for (const [filePath, fileTasks] of tasksByFile) {
      const file = this.app.vault.getAbstractFileByPath(filePath);
      if (!(file instanceof TFile)) continue;

      try {
        await this.app.vault.process(file, (content) => {
          const lines = content.split('\n');
          for (const task of fileTasks) {
            // Skip lines edited since the scan; they are picked up next sync
            if (lines[task.lineNumber] !== task.originalLine) continue;
            const normalized = normalizeShorthand(task.originalLine);
            lines[task.lineNumber] = normalized;
            task.originalLine = normalized;
          }
          return lines.join('\n');
        });
      } catch (error) {
        console.error(`Todoist Sync: Failed to normalize shorthand in ${filePath}:`, error);
      }
    }
  }

  /**
   * Create a Todoist task from an Obsidian task, with optional parentId
   */
  private async createTodoistTaskWithParent(task: ParsedObsidianTask, parentId: string | null): Promise<TodoistTask> {
    // Resolve project ID from project name if provided
    let projectId = this.settings.defaultProjectId || undefined;
    if (task.projectName) {
      const resolvedId = this.todoistService.getProjectIdByName(task.projectName);
      if (resolvedId) projectId = resolvedId;
    }

    const todoistTask = await this.todoistService.createTask(task.content, {
      projectId: parentId ? undefined : projectId, // Subtasks inherit project from parent
      parentId: parentId ?? undefined,
      priority: task.priority,
      dueDate: task.dueDate ?? undefined,
      labels: task.labels,
      description: this.buildDescriptionWithSource(task.filePath, task.description),
    });

    await this.updateObsidianTaskLine(task, (line) => addTodoistIdToLine(line, todoistTask.id));

    this.syncState.tasks[todoistTask.id] = {
      todoistId: todoistTask.id,
      parentId: parentId,
      filePath: task.filePath,
      lineNumber: task.lineNumber,
      contentHash: generateContentHash(task),
      lastSynced: Date.now(),
      obsidianCompleted: task.isCompleted,
      todoistCompleted: todoistTask.isCompleted,
      projectId: todoistTask.projectId,
    };

    if (task.isCompleted) {
      await this.todoistService.completeTask(todoistTask.id);
    }

    return todoistTask;
  }

  /**
   * @deprecated Use createTodoistTaskWithParent instead
   */
  private async createTodoistTask(task: ParsedObsidianTask): Promise<void> {
    await this.createTodoistTaskWithParent(task, task.parentId);
  }

  /**
   * Sync an existing task between Obsidian and Todoist
   */
  private async syncExistingTask(
    obsidianTask: ParsedObsidianTask,
    todoistTask: TodoistTask
  ): Promise<'updated' | 'conflict' | 'completed' | 'unchanged'> {
    const obsidianCompleted = obsidianTask.isCompleted;
    const todoistCompleted = todoistTask.isCompleted;

    // Handle completion status sync
    if (obsidianCompleted !== todoistCompleted) {
      if (obsidianCompleted && !todoistCompleted) {
        await this.todoistService.completeTask(todoistTask.id);
        this.updateSyncStateTask(todoistTask.id, obsidianTask, true, todoistTask);
        return 'completed';
      } else if (!obsidianCompleted && todoistCompleted) {
        if (this.settings.conflictResolution === 'todoist-wins') {
          await this.markObsidianTaskCompleted(obsidianTask);
          this.updateSyncStateTask(todoistTask.id, obsidianTask, true, todoistTask);
          return 'completed';
        } else if (this.settings.conflictResolution === 'obsidian-wins') {
          await this.todoistService.reopenTask(todoistTask.id);
          this.updateSyncStateTask(todoistTask.id, obsidianTask, false, todoistTask);
          return 'updated';
        } else {
          await this.markObsidianTaskCompleted(obsidianTask);
          this.updateSyncStateTask(todoistTask.id, obsidianTask, true, todoistTask);
          return 'conflict';
        }
      }
    }

    // Check for content changes between Obsidian and Todoist
    const todoistContent = todoistTask.content;
    const todoistPriority = todoistTask.priority as TodoistPriority;
    const todoistDueDate = TodoistService.parseDueDate(todoistTask);

    const contentDiffers = obsidianTask.content !== todoistContent;
    const priorityDiffers = obsidianTask.priority !== todoistPriority;
    const dueDateDiffers = obsidianTask.dueDate !== todoistDueDate;

    const todoistLabels = [...(todoistTask.labels ?? [])].sort();
    const obsidianLabels = [...obsidianTask.labels].sort();
    const labelsDiffer = JSON.stringify(todoistLabels) !== JSON.stringify(obsidianLabels);

    const projectDiffers = this.projectDiffers(obsidianTask, todoistTask);

    const hasChanges = contentDiffers || priorityDiffers || dueDateDiffers || labelsDiffer || projectDiffers;

    if (!hasChanges) {
      this.updateSyncStateTask(todoistTask.id, obsidianTask, obsidianCompleted, todoistTask);
      return 'unchanged';
    }

    // Determine which side changed since the last sync using the stored content
    // hash. After a successful sync Obsidian and Todoist are identical, so the
    // stored hash represents the last-known state of both sides.
    const storedHash = this.syncState.tasks[todoistTask.id]?.contentHash ?? '';
    const currentObsidianHash = generateContentHash(obsidianTask);

    // Build a comparable hash from the current Todoist state.
    // generateContentHash sorts labels internally, so order doesn't matter.
    const todoistAsObsidian: ParsedObsidianTask = {
      ...obsidianTask,
      content: todoistContent,
      priority: todoistPriority,
      dueDate: todoistDueDate,
      labels: todoistTask.labels ?? [],
      isCompleted: todoistTask.isCompleted,
      parentId: todoistTask.parentId ?? null,
      projectId: todoistTask.projectId,
    };
    const currentTodoistHash = generateContentHash(todoistAsObsidian);

    const obsidianChanged = currentObsidianHash !== storedHash;
    const todoistChanged = currentTodoistHash !== storedHash;

    // Project moved in Todoist (content hash unchanged on both sides) → pull to Obsidian
    if (projectDiffers && !obsidianChanged && !todoistChanged) {
      await this.updateObsidianTaskFromTodoist(obsidianTask, todoistTask);
      this.updateSyncStateTask(todoistTask.id, obsidianTask, obsidianCompleted, todoistTask);
      return 'updated';
    }

    // Only Obsidian changed → push to Todoist regardless of conflict policy
    if (obsidianChanged && !todoistChanged) {
      await this.todoistService.updateTask(todoistTask.id, {
        content: obsidianTask.content,
        priority: obsidianTask.priority,
        dueString: obsidianTask.dueDate ?? undefined,
        labels: obsidianTask.labels,
      });
      this.updateSyncStateTask(todoistTask.id, obsidianTask, obsidianCompleted, todoistTask);
      return 'updated';
    }

    // Only Todoist changed → pull to Obsidian regardless of conflict policy
    if (todoistChanged && !obsidianChanged) {
      await this.updateObsidianTaskFromTodoist(obsidianTask, todoistTask);
      this.updateSyncStateTask(todoistTask.id, obsidianTask, obsidianCompleted, todoistTask);
      return 'updated';
    }

    // Both sides changed (or hash unavailable) → apply conflict resolution policy
    if (this.settings.conflictResolution === 'obsidian-wins') {
      await this.todoistService.updateTask(todoistTask.id, {
        content: obsidianTask.content,
        priority: obsidianTask.priority,
        dueString: obsidianTask.dueDate ?? undefined,
        labels: obsidianTask.labels,
      });
      this.updateSyncStateTask(todoistTask.id, obsidianTask, obsidianCompleted, todoistTask);
      return 'updated';
    } else if (this.settings.conflictResolution === 'todoist-wins') {
      await this.updateObsidianTaskFromTodoist(obsidianTask, todoistTask);
      this.updateSyncStateTask(todoistTask.id, obsidianTask, obsidianCompleted, todoistTask);
      return 'updated';
    } else {
      this.pendingConflicts.push({
        todoistId: todoistTask.id,
        filePath: obsidianTask.filePath,
        lineNumber: obsidianTask.lineNumber,
        obsidianContent: obsidianTask.content,
        todoistContent: todoistContent,
        obsidianCompleted,
        todoistCompleted,
      });
      return 'conflict';
    }
  }

  /**
   * Update sync state for a task
   */
  private updateSyncStateTask(
    todoistId: string,
    obsidianTask: ParsedObsidianTask,
    completed: boolean,
    todoistTask?: TodoistTask
  ): void {
    this.syncState.tasks[todoistId] = {
      todoistId,
      parentId: todoistTask?.parentId ?? obsidianTask.parentId ?? null,
      filePath: obsidianTask.filePath,
      lineNumber: obsidianTask.lineNumber,
      contentHash: generateContentHash(obsidianTask),
      lastSynced: Date.now(),
      obsidianCompleted: completed,
      todoistCompleted: completed,
      projectId: todoistTask?.projectId ?? obsidianTask.projectId ?? null,
    };
  }

  /**
   * Update Obsidian task from Todoist data
   */
  private async updateObsidianTaskFromTodoist(
    obsidianTask: ParsedObsidianTask,
    todoistTask: TodoistTask
  ): Promise<void> {
    // A subtask's project is inherited from its parent, so it isn't written
    // on the subtask line
    const projectName = todoistTask.parentId
      ? obsidianTask.projectName
      : this.resolveProjectName(todoistTask.projectId);

    const updatedTask: ParsedObsidianTask = {
      ...obsidianTask,
      content: todoistTask.content,
      priority: todoistTask.priority as TodoistPriority,
      dueDate: TodoistService.parseDueDate(todoistTask),
      isCompleted: todoistTask.isCompleted,
      labels: todoistTask.labels ?? [],
      projectName,
    };

    // Keep the line's own indentation and sync tag: an indented task that
    // carries the tag would otherwise drop out of sync
    const original = obsidianTask.originalLine;
    const newLine = buildTaskLine(updatedTask, this.settings.syncTag, {
      indent: original.match(/^\s*/)?.[0] ?? '',
      includeSyncTag: lineHasSyncTag(original, this.settings.syncTag),
    });
    await this.updateObsidianTaskLine(obsidianTask, () => newLine);
  }

  /**
   * Mark an Obsidian task as completed
   */
  private async markObsidianTaskCompleted(task: ParsedObsidianTask): Promise<void> {
    await this.updateObsidianTaskLine(task, (line) => updateTaskCompletion(line, true));
  }

  /**
   * Rewrite the line of an Obsidian task. The line is looked up again in the
   * current file (by Todoist ID, or by its scanned text), since lines may have
   * moved since the vault scan; writing to a stale line number would put the
   * change, such as a new Todoist ID, on the wrong task.
   */
  private async updateObsidianTaskLine(
    task: ParsedObsidianTask,
    transform: (line: string) => string
  ): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(task.filePath);
    if (!(file instanceof TFile)) {
      throw new Error(`File not found: ${task.filePath}`);
    }

    let found = true;
    await this.app.vault.process(file, (content) => {
      const lines = content.split('\n');
      const index = this.findTaskLine(lines, task);
      if (index === -1) {
        found = false;
        return content;
      }
      lines[index] = transform(lines[index]);
      return lines.join('\n');
    });

    if (!found) {
      throw new Error(`Task line not found in ${task.filePath}: ${task.content}`);
    }
  }

  /**
   * Find the current line index of a task, preferring its scanned line number.
   */
  private findTaskLine(lines: string[], task: ParsedObsidianTask): number {
    const matches = task.todoistId
      ? (line: string) => line.includes(`todoist-id:${task.todoistId}`)
      : (line: string) => line === task.originalLine;

    if (task.lineNumber < lines.length && matches(lines[task.lineNumber])) {
      return task.lineNumber;
    }
    return lines.findIndex(matches);
  }

  /**
   * Import a Todoist task (and its subtasks) at the cursor position in a file.
   * Returns the number of lines inserted.
   */
  async importTaskAtCursor(
    task: TodoistTask,
    subtasks: TodoistTask[],
    filePath: string,
    lineNumber: number
  ): Promise<number> {
    const projectName = this.resolveProjectName(task.projectId);

    const parentParsed: ParsedObsidianTask = {
      originalLine: '',
      lineNumber,
      filePath,
      content: task.content,
      isCompleted: task.isCompleted,
      todoistId: task.id,
      parentId: task.parentId ?? null,
      parentLineNumber: null,
      indentLevel: 0,
      dueDate: TodoistService.parseDueDate(task),
      priority: task.priority as TodoistPriority,
      labels: task.labels ?? [],
      description: task.description ?? '',
      projectId: task.projectId,
      projectName,
      lastModified: Date.now(),
    };

    const lines: string[] = [buildTaskLine(parentParsed, this.settings.syncTag)];

    // Add to sync state
    this.syncState.tasks[task.id] = {
      todoistId: task.id,
      parentId: task.parentId ?? null,
      filePath,
      lineNumber,
      contentHash: generateContentHash(parentParsed),
      lastSynced: Date.now(),
      obsidianCompleted: task.isCompleted,
      todoistCompleted: task.isCompleted,
      projectId: task.projectId,
    };

    // Build subtask lines
    for (let i = 0; i < subtasks.length; i++) {
      const sub = subtasks[i];
      const subParsed: ParsedObsidianTask = {
        originalLine: '',
        lineNumber: lineNumber + 1 + i,
        filePath,
        content: sub.content,
        isCompleted: sub.isCompleted,
        todoistId: sub.id,
        parentId: sub.parentId ?? task.id,
        parentLineNumber: lineNumber,
        indentLevel: 1,
        dueDate: TodoistService.parseDueDate(sub),
        priority: sub.priority as TodoistPriority,
        labels: sub.labels ?? [],
        description: sub.description ?? '',
        projectId: sub.projectId,
        projectName: null,
        lastModified: Date.now(),
      };

      lines.push(buildTaskLine(subParsed, this.settings.syncTag));

      this.syncState.tasks[sub.id] = {
        todoistId: sub.id,
        parentId: sub.parentId ?? task.id,
        filePath,
        lineNumber: lineNumber + 1 + i,
        contentHash: generateContentHash(subParsed),
        lastSynced: Date.now(),
        obsidianCompleted: sub.isCompleted,
        todoistCompleted: sub.isCompleted,
        projectId: sub.projectId,
      };
    }

    // Insert lines into the file
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) {
      throw new Error(`File not found: ${filePath}`);
    }

    const fileContent = await this.app.vault.read(file);
    const fileLines = fileContent.split('\n');
    fileLines.splice(lineNumber, 0, ...lines);
    await this.app.vault.modify(file, fileLines.join('\n'));

    return lines.length;
  }

  /**
   * Create a Todoist task from the current editor line
   */
  async createTaskFromLine(
    filePath: string,
    lineNumber: number,
    lineContent: string
  ): Promise<{ success: boolean; message: string }> {
    if (!this.todoistService.isInitialized()) {
      return { success: false, message: 'Todoist API not configured. Please add your API key in settings.' };
    }

    const taskMatch = lineContent.match(/^(\s*)[-*]\s+\[([ xX])\]\s+(.*)$/);
    
    let content: string;
    let isTask = false;
    let prefix = '';

    if (taskMatch) {
      isTask = true;
      prefix = taskMatch[1];
      content = taskMatch[3];
      
      const todoistIdMatch = content.match(/<!--\s*todoist-id:\s*([\w]+)\s*-->/);
      if (todoistIdMatch) {
        return { success: false, message: 'Task is already synced with Todoist.' };
      }

      const syncTagPattern = new RegExp(this.settings.syncTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      if (!syncTagPattern.test(content)) {
        content = content.trim() + ' ' + this.settings.syncTag;
      }
    } else {
      const trimmed = lineContent.trim();
      if (!trimmed) {
        return { success: false, message: 'Cannot create task from empty line.' };
      }
      
      let cleanedContent = trimmed
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+\.\s+/, '')
        .trim();
      
      if (!cleanedContent) {
        return { success: false, message: 'Cannot create task from empty bullet.' };
      }
      
      content = cleanedContent + ' ' + this.settings.syncTag;
      prefix = lineContent.match(/^(\s*)/)?.[1] ?? '';
    }

    // Parse the line like a sync would, so metadata (priority, due date,
    // labels, project, shorthand) is sent to Todoist rather than kept in the title
    const parsed = parseTaskLine(
      `- [ ] ${content}`,
      lineNumber,
      filePath,
      this.settings.syncTag,
      Date.now(),
      false,
      this.settings.parseShorthand
    );
    if (!parsed || !parsed.content) {
      return { success: false, message: 'Cannot create task without a title.' };
    }
    const cleanContent = parsed.content;

    try {
      let projectId = this.settings.defaultProjectId || undefined;
      if (parsed.projectName) {
        await this.todoistService.ensureProjectCache();
        projectId = this.todoistService.getProjectIdByName(parsed.projectName) ?? projectId;
      }

      const todoistTask = await this.todoistService.createTask(cleanContent, {
        projectId,
        priority: parsed.priority,
        dueDate: parsed.dueDate ?? undefined,
        labels: parsed.labels,
        description: this.buildDescriptionWithSource(filePath),
      });

      const file = this.app.vault.getAbstractFileByPath(filePath);
      if (!(file instanceof TFile)) {
        return { success: false, message: 'File not found.' };
      }

      const fileContent = await this.app.vault.read(file);
      const lines = fileContent.split('\n');

      let newLine: string;
      if (isTask) {
        newLine = addTodoistIdToLine(lineContent, todoistTask.id);
        if (!new RegExp(this.settings.syncTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(newLine)) {
          newLine = newLine.replace(/(\s*)<!--/, ` ${this.settings.syncTag}$1<!--`);
        }
      } else {
        newLine = `${prefix}- [ ] ${content} <!-- todoist-id:${todoistTask.id} -->`;
      }
      if (this.settings.parseShorthand) {
        newLine = normalizeShorthand(newLine);
      }

      lines[lineNumber] = newLine;
      await this.app.vault.modify(file, lines.join('\n'));

      this.syncState.tasks[todoistTask.id] = {
        todoistId: todoistTask.id,
        parentId: null,
        filePath,
        lineNumber,
        contentHash: generateContentHash(parsed),
        lastSynced: Date.now(),
        obsidianCompleted: false,
        todoistCompleted: false,
        projectId: todoistTask.projectId,
      };

      return { success: true, message: `Created Todoist task: ${cleanContent}` };
    } catch (error) {
      console.error('Failed to create Todoist task:', error);
      return { success: false, message: `Failed to create task: ${error}` };
    }
  }

  getPendingConflicts(): SyncConflict[] {
    return this.pendingConflicts;
  }

  clearPendingConflicts(): void {
    this.pendingConflicts = [];
  }
}
