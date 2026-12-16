function run(argv) {
  const [action, ...args] = argv;
  if (args.some((value) => !value.trim())) throw Error('参数不能为空');
  const app = Application('Calendar');
  const start = new Date(args[args.length - 2]);
  const end = new Date(args[args.length - 1]);
  if (!(end > start)) throw Error('需要有效的起止时间');
  if (action === 'list' && args.length === 2) {
    const rows = [];
    for (const cal of app.calendars()) {
      const matches = cal.events.whose({
        _and: [{ startDate: { '<': end } }, { endDate: { '>': start } }],
      })();
      for (const e of matches.slice(0, 50))
        rows.push({
          calendar: cal.name(),
          title: e.summary(),
          start: e.startDate(),
          end: e.endDate(),
        });
    }
    return JSON.stringify({
      events: rows.sort((a, b) => a.start - b.start).slice(0, 50),
      note: '重复日程仅显示首次发生，后续重复的活动可能遗漏。',
    });
  }
  if (action === 'create' && args.length === 4) {
    app.calendars
      .byName(args[0])
      .events.push(app.Event({ summary: args[1], startDate: start, endDate: end }));
    return '已添加活动';
  }
  throw Error('请核对操作和参数');
}
