import * as cp from "child_process";
import * as rg from "@vscode/ripgrep";
import { truncateGrepResult, MAX_TOKENS } from "../../utils/token";
const ASAR_PATH_PATTERN = /\.asar([/\\])/;
export function resolveRipgrepBinaryPath(rgPath = rg.rgPath) {
    return rgPath.replace(ASAR_PATH_PATTERN, '.asar.unpacked$1');
}
function parseRipgrepOutput(output, outputMode) {
    const lines = output
        .trim()
        .split('\n')
        .filter((line) => line.trim());
    const matches = [];
    const filesSet = new Set();
    const countsMap = new Map();
    const contextMap = new Map();
    for (const line of lines) {
        if (!line.trim())
            continue;
        try {
            const json = JSON.parse(line);
            if (json.type === 'match' && json.data) {
                const data = json.data;
                const filePath = data.path?.text || '';
                const lineNumber = data.line_number || 0;
                const lineText = data.lines?.text || '';
                const firstSubmatch = data.submatches?.[0];
                if (filePath) {
                    filesSet.add(filePath);
                    countsMap.set(filePath, (countsMap.get(filePath) || 0) + 1);
                    if (outputMode === 'content') {
                        const match = {
                            file: filePath,
                            line: lineNumber,
                            column: firstSubmatch?.start || 0,
                            content: lineText.replace(/\n$/, ''),
                        };
                        const contextKey = `${filePath}:${lineNumber}`;
                        const context = contextMap.get(contextKey);
                        if (context) {
                            if (context.before.length > 0) {
                                match.context_before = context.before;
                            }
                            if (context.after.length > 0) {
                                match.context_after = context.after;
                            }
                        }
                        matches.push(match);
                    }
                }
            }
            // 处理上下文行（如果启用了 -A/-B/-C）
            if (json.type === 'context' && json.data && outputMode === 'content') {
                const filePath = json.data.path?.text || '';
                const lineNumber = json.data.line_number || 0;
                // 这里需要根据行号判断是 before 还是 after
                // 简化处理：ripgrep 会按顺序输出，可以根据实际需求优化
                const contextKey = `${filePath}:${lineNumber}`;
                if (!contextMap.has(contextKey)) {
                    contextMap.set(contextKey, { before: [], after: [] });
                }
            }
        }
        catch (e) {
            // 忽略无法解析的行（可能是错误信息或其他非 JSON 输出）
            console.warn('[Ripgrep] Failed to parse line:', line, e);
        }
    }
    return {
        matches: outputMode === 'content' ? matches : undefined,
        files: outputMode === 'files_with_matches' ? Array.from(filesSet) : undefined,
        counts: outputMode === 'count'
            ? Array.from(countsMap.entries()).map(([file, count]) => ({ file, count }))
            : undefined,
        total_matches: matches.length || filesSet.size || 0,
    };
}
export async function executeRipgrep(params) {
    const startTime = Date.now();
    try {
        const { pattern, path: searchPath = process.cwd(), output_mode = 'files_with_matches', glob, type, i: ignoreCase, n: showLineNumbers, A: linesAfter, B: linesBefore, C: linesContext, multiline, head_limit, } = params;
        console.log(`[Ripgrep] Searching for pattern: "${pattern}" in: ${searchPath}`);
        const args = [];
        args.push('--json');
        // 基本参数：pattern 必须在前面
        args.push(pattern);
        if (output_mode === 'files_with_matches') {
            args.push('--files-with-matches');
        }
        else if (output_mode === 'count') {
            args.push('--count');
        }
        // content 模式不需要特殊参数，默认就是输出内容
        if (ignoreCase) {
            args.push('-i');
        }
        // 行号（在 content 模式下默认会有，-n 主要影响非 JSON 输出）
        if (showLineNumbers && output_mode === 'content') {
            args.push('-n');
        }
        if (linesAfter && linesAfter > 0) {
            args.push('-A', String(linesAfter));
        }
        if (linesBefore && linesBefore > 0) {
            args.push('-B', String(linesBefore));
        }
        if (linesContext && linesContext > 0) {
            args.push('-C', String(linesContext));
        }
        if (multiline) {
            args.push('-U', '--multiline-dotall');
        }
        if (head_limit && head_limit > 0) {
            args.push('-m', String(head_limit));
        }
        if (glob) {
            args.push('--glob', glob);
        }
        if (type) {
            args.push('--type', type);
        }
        args.push('--no-heading');
        args.push('--no-messages');
        // 搜索路径必须在最后添加
        if (searchPath) {
            args.push(searchPath);
        }
        const rgPath = resolveRipgrepBinaryPath();
        console.log(`[Ripgrep] Command: ${rgPath} ${args.join(' ')}`);
        return new Promise((resolve) => {
            const rgProcess = cp.spawn(rgPath, args, {
                // 不设置 cwd，让 ripgrep 使用绝对路径
                env: { ...process.env },
            });
            let stdout = '';
            let stderr = '';
            rgProcess.stdout.on('data', (data) => {
                stdout += data.toString();
            });
            rgProcess.stderr.on('data', (data) => {
                stderr += data.toString();
            });
            rgProcess.on('close', (code) => {
                const duration = Date.now() - startTime;
                console.log(`[Ripgrep] Process exited with code ${code}, duration: ${duration}ms`);
                // ripgrep 退出码：
                // 0 = 找到匹配
                // 1 = 没找到匹配（这不是错误）
                // 2 = 执行错误
                if (code === 2) {
                    const errorMsg = stderr || 'Ripgrep execution failed';
                    console.error(`[Ripgrep] Error:`, errorMsg);
                    resolve({
                        success: false,
                        error: errorMsg,
                        total_matches: 0,
                        duration,
                    });
                    return;
                }
                try {
                    const result = parseRipgrepOutput(stdout, output_mode);
                    console.log(`[Ripgrep] Found ${result.total_matches} matches in ${duration}ms`);
                    const truncatedResult = truncateGrepResult(result, Math.floor(MAX_TOKENS * 0.7));
                    resolve({
                        success: true,
                        ...truncatedResult,
                        duration,
                    });
                }
                catch (error) {
                    console.error(`[Ripgrep] Parse error:`, error);
                    resolve({
                        success: false,
                        error: error instanceof Error ? error.message : 'Failed to parse results',
                        total_matches: 0,
                        duration,
                    });
                }
            });
            rgProcess.on('error', (error) => {
                const duration = Date.now() - startTime;
                console.error(`[Ripgrep] Spawn error:`, error);
                resolve({
                    success: false,
                    error: `Failed to spawn ripgrep: ${error.message}`,
                    total_matches: 0,
                    duration,
                });
            });
        });
    }
    catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[Ripgrep] Unexpected error:`, error);
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error',
            total_matches: 0,
            duration,
        };
    }
}
export async function getRipgrepVersion() {
    return new Promise((resolve, reject) => {
        const rgProcess = cp.spawn(resolveRipgrepBinaryPath(), ['--version']);
        let stdout = '';
        rgProcess.stdout.on('data', (data) => {
            stdout += data.toString();
        });
        rgProcess.on('close', (code) => {
            if (code === 0) {
                resolve(stdout.trim());
            }
            else {
                reject(new Error('Failed to get ripgrep version'));
            }
        });
        rgProcess.on('error', (error) => {
            reject(error);
        });
    });
}
export function isRipgrepAvailable() {
    try {
        return resolveRipgrepBinaryPath().length > 0;
    }
    catch {
        return false;
    }
}
