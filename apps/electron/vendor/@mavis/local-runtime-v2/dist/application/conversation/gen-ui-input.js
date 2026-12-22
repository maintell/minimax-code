/**
 * 把请求里的 gen_ui 转成随输入保存的附加信息。数量和大小的限流、JSON 校验由 harness 的
 * snapshot 统一执行，这里只做形状映射，保持和其他输入字段一样“随队列冻结”。
 */
export function toGenUiInputFacts(genUi, facts = {}) {
    if (!genUi)
        return undefined;
    const states = (genUi.states ?? []).map((state) => ({
        widgetId: state.widgetId,
        title: state.title,
        stateJson: state.stateJson,
    }));
    const publish = genUi.publish
        ? {
            widgetId: genUi.publish.widgetId,
            title: genUi.publish.title,
            ...(genUi.publish.contentSha256 ? { contentSha256: genUi.publish.contentSha256 } : {}),
            ...(facts.genUiPublishPrevious ? { previous: facts.genUiPublishPrevious } : {}),
        }
        : undefined;
    if (states.length === 0 && !publish)
        return undefined;
    return {
        genUi: { ...(states.length > 0 ? { states } : {}), ...(publish ? { publish } : {}) },
    };
}
//# sourceMappingURL=gen-ui-input.js.map