function run(argv) {
  const [action, ...args] = argv;
  if (args.some((value) => !value.trim())) throw Error('参数不能为空');
  if (action === 'reply' && args.length === 2) {
    const app = Application('Messages');
    const chat = app.chats.byId(args[0]);
    if (!chat.exists()) throw Error('找不到指定的信息会话');
    const handles = chat.participants.handle();
    if (handles.length !== 1) throw Error('只能回复单人会话');
    const dialog = Application.currentApplication();
    dialog.includeStandardAdditions = true;
    dialog.displayDialog('收件人：' + handles[0] + '\n\n' + args[1], {
      withTitle: '发送信息',
      buttons: ['取消', '发送'],
      cancelButton: '取消',
      defaultButton: '取消',
    });
    app.send(args[1], { to: chat });
    return '已将回复交给信息应用';
  }
  if (action === 'read' && args.length === 1) {
    ObjC.import('Foundation');
    const db = ObjC.unwrap($.NSHomeDirectory()) + '/Library/Messages/chat.db';
    const handle = args[0].replace(/'/g, "''");
    const sql =
      "SELECT c.guid AS chat, datetime(m.date / 1000000000 + 978307200, 'unixepoch', 'localtime') AS time, m.is_from_me, m.text FROM message m JOIN chat_message_join j ON j.message_id=m.ROWID JOIN chat c ON c.ROWID=j.chat_id WHERE c.chat_identifier='" +
      handle +
      "' ORDER BY m.date DESC LIMIT 20";
    const task = $.NSTask.alloc.init;
    task.launchPath = '/usr/bin/sqlite3';
    task.arguments = ['-readonly', '-json', db, sql];
    const pipe = $.NSPipe.pipe;
    task.standardOutput = pipe;
    task.launch;
    const data = pipe.fileHandleForReading.readDataToEndOfFile;
    task.waitUntilExit;
    if (task.terminationStatus !== 0) throw Error('无法读取信息，请检查系统的完全磁盘访问权限');
    return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)) || '[]';
  }
  throw Error('请核对操作和参数');
}
