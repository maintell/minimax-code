function run(argv) {
  const [action, ...args] = argv;
  if (args.some((value) => !value.trim())) throw Error('参数不能为空');
  const app = Application('Notes');
  if (action === 'search' && args.length === 1) {
    return JSON.stringify(
      app.notes
        .whose({ name: { _contains: args[0] } })()
        .slice(0, 20)
        .map((n) => ({ title: n.name(), text: n.plaintext().slice(0, 4000) })),
    );
  }
  if (action === 'create' && args.length === 2) {
    const escape = (s) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
    app.make({ new: 'note', withProperties: { name: args[0], body: escape(args[1]) } });
    return '已创建备忘录';
  }
  throw Error('请核对操作和参数');
}
