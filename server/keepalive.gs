/**
 * Render-এর ফ্রি সার্ভার জাগিয়ে রাখার স্ক্রিপ্ট (Google Apps Script)
 *
 * ১. script.google.com -> New project
 * ২. Code.gs-এর সব লেখা মুছে এই পুরো ফাইলটা পেস্ট করুন
 * ৩. নিচের SERVER_URL-এ আপনার Render-এর ঠিকানা বসিয়ে Save করুন
 * ৪. উপরের মেনু থেকে installTrigger বেছে Run চাপুন (একবারই), অনুমতি দিন
 */

const SERVER_URL = 'https://YOUR-SERVICE-NAME.onrender.com';

function keepAlive() {
  const url = SERVER_URL.replace(/\/+$/, '') + '/ping';
  try {
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    console.log(res.getResponseCode() + ' ' + res.getContentText().slice(0, 50));
  } catch (err) {
    console.error('ping ব্যর্থ: ' + err);
  }
}

function installTrigger() {
  if (SERVER_URL.indexOf('YOUR-SERVICE-NAME') !== -1) {
    throw new Error('আগে SERVER_URL-এ আপনার Render ঠিকানা বসান।');
  }
  removeTrigger(); // একই টাইমার দুবার যেন না বসে
  ScriptApp.newTrigger('keepAlive').timeBased().everyMinutes(5).create();
  keepAlive();
  console.log('টাইমার বসেছে: প্রতি ৫ মিনিটে পিং হবে।');
}

function removeTrigger() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'keepAlive')
    .forEach((t) => ScriptApp.deleteTrigger(t));
}
