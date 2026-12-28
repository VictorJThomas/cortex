// Imported before anything else: stdout carries protocol messages only.
process.env.LOG_STDERR = '1';
// Plain JSON log lines, without the worker thread of the pretty printer.
process.env.NODE_ENV ??= 'production';
// A library that prints would break the protocol; postgres notices go to console.log.
console.log = console.info = console.debug = console.dir = console.table = console.error;
