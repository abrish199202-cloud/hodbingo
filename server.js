const { Markup } = require('telegraf');
const GAME_URL = 'https://hodbingo.onrender.com';

bot.on('contact', async (ctx) => {
  const c = ctx.message.contact;

  // only accept the person's own number
  if (c.user_id !== ctx.from.id) {
    return ctx.reply('Please share your own contact.');
  }

  // save c.phone_number for ctx.from.id here
  // (give the starting demo Birr only the first time)

  await ctx.reply('✅ Registration successful! You have 20 demo Birr.',
    Markup.removeKeyboard());
  await ctx.reply('Tap below to start playing:',
    Markup.inlineKeyboard([
      Markup.button.webApp('🎮 Start Game', GAME_URL)
    ]));
});
