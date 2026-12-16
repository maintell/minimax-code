function run(argv) {
  const [action, ...args] = argv;
  if (args.some((value) => !value.trim())) throw Error('参数不能为空');
  const app = Application('Reminders');
  if (action === 'list' && args.length === 0) {
    return JSON.stringify(
      app.reminders
        .whose({ completed: false })()
        .slice(0, 30)
        .map((r) => ({ title: r.name(), due: r.dueDate() })),
    );
  }
  if (action === 'create' && (args.length === 1 || args.length === 2)) {
    const props = { name: args[0] };
    if (args[1]) {
      props.dueDate = new Date(args[1]);
      if (!Number.isFinite(props.dueDate.getTime())) throw Error('无效的提醒时间');
    }
    app.defaultList.reminders.push(app.Reminder(props));
    return '已创建提醒';
  }
  throw Error('请核对操作和参数');
}
