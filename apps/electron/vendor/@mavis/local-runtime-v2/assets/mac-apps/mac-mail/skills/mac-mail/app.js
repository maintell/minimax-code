function run(argv) {
  const [action, ...args] = argv;
  if (args.some((value) => !value.trim())) throw Error('参数不能为空');
  const app = Application('Mail');
  if (action === 'search' && args.length === 1) {
    const matches = app.inbox.messages.whose({ subject: { _contains: args[0] } })();
    return JSON.stringify(
      matches
        .slice(0, 20)
        .map((m) => ({
          id: m.id(),
          subject: m.subject(),
          sender: m.sender(),
          date: m.dateReceived(),
        })),
    );
  }
  if (action === 'draft' && args.length === 2 && /^\d+$/.test(args[0])) {
    const draft = app.reply(app.inbox.messages.byId(Number(args[0])), { openingWindow: true });
    draft.content = args[1] + '\n\n' + draft.content();
    return '已打开回复草稿';
  }
  throw Error('请核对操作和参数');
}
