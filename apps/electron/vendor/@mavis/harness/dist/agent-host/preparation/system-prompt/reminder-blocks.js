import { isCompleteSystemReminderBlock } from '../../execution/model-hooks/system-reminder-tags.js';
export function modelCapabilities(agentConfig) {
    return readRecord(readRecord(agentConfig.model)?.capabilities);
}
export function buildSlashSkillReminder(canonical, agentConfig) {
    const skills = Array.isArray(agentConfig.skills) ? agentConfig.skills : [];
    const names = skills
        .map((skill) => readString(readRecord(skill), 'name'))
        .filter((name) => name !== undefined);
    let name;
    for (const message of canonical.messages) {
        const requested = /^\/([A-Za-z0-9][A-Za-z0-9._-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?)(?:\s|$)/u.exec(message.text.trimStart())?.[1];
        if (!requested)
            continue;
        name = names.find((candidate) => candidate.toLowerCase() === requested.toLowerCase());
        if (name)
            break;
    }
    return name
        ? [
            '<system-reminder>',
            `The user referenced the \`${name}\` skill via \`/${name}\`.`,
            'Treat this as an explicit request to use that skill, not as plain slash-command text.',
            '',
            `Before responding, call the \`skill\` tool with \`name: "${name}"\` to load the full SKILL.md instructions, then follow that skill exactly.`,
            'Do NOT respond based on the description in `<available_skills>` alone — the description only summarizes when to use it; the SKILL.md contains the actual workflow, constraints, and required outputs.',
            '',
            "If after loading the skill you genuinely need clarification, ask AFTER you've read the skill, not before.",
            '</system-reminder>',
        ].join('\n')
        : '';
}
export function optionalReminderBlock(owner, content) {
    const block = content.trim();
    if (!block)
        return '';
    if (!isCompleteSystemReminderBlock(block)) {
        throw new TypeError(`Local Turn ${owner} reminder owner must return one complete <system-reminder> block or an empty string.`);
    }
    return block;
}
function readRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
function readString(value, key) {
    const candidate = value?.[key];
    return typeof candidate === 'string' && candidate ? candidate : undefined;
}
//# sourceMappingURL=reminder-blocks.js.map