function run(argv) {
  const [action, ...args] = argv;
  if (args.some((value) => !value.trim())) throw Error('参数不能为空');
  if (action === 'find' && args.length === 2) return findPlaces(args[1] + ' ' + args[0]);
  if (action === 'search' && args.length === 1) {
    ObjC.import('AppKit');
    const url = $.NSURL.URLWithString('maps://?q=' + encodeURIComponent(args[0]));
    if (!$.NSWorkspace.sharedWorkspace.openURL(url)) throw Error('无法打开地图');
    return '已在地图中打开搜索';
  }
  throw Error('请核对操作和参数');
}

function findPlaces(query) {
  ObjC.import('MapKit');
  const request = $.MKLocalSearchRequest.alloc.init;
  request.naturalLanguageQuery = query;
  const search = $.MKLocalSearch.alloc.initWithRequest(request);
  let done = false,
    places = [],
    error = '';
  search.startWithCompletionHandler((response, failure) => {
    try {
      if (failure && !failure.isNil()) error = ObjC.unwrap(failure.localizedDescription);
      else {
        const items = response.mapItems;
        for (let i = 0; i < Math.min(Number(items.count), 8); i++) {
          const item = items.objectAtIndex(i);
          places.push({ name: ObjC.unwrap(item.name), address: ObjC.unwrap(item.placemark.title) });
        }
      }
    } finally {
      done = true;
    }
  });
  const deadline = Date.now() + 10000;
  while (!done && Date.now() < deadline)
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
  if (!done) {
    search.cancel;
    throw Error('搜索超时');
  }
  if (error) throw Error(error);
  return JSON.stringify(places);
}
