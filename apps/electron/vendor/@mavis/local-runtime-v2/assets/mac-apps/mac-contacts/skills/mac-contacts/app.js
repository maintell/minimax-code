function run(argv) {
  const [action, ...args] = argv;
  if (args.some((value) => !value.trim())) throw Error('参数不能为空');
  if (action === 'search' && args.length === 1) {
    const matches = Application('Contacts').people.whose({ name: { _contains: args[0] } })();
    return JSON.stringify(
      matches
        .slice(0, 20)
        .map((p) => ({ name: p.name(), phones: p.phones.value(), emails: p.emails.value() })),
    );
  }
  throw Error('请核对操作和参数');
}
