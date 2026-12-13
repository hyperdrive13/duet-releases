// runner fixture: crashes after a few checks, before its summary
console.log('ok 1'); console.log('ok 2');
setTimeout(() => { throw new Error('deliberate crash for the runner test'); }, 10);
