// This tells Telegram to show the Menu button
bot.setMyCommands([
    { command: '/start', description: 'Start the bot' },
    { command: '/play', description: '🎮 Play Game' },
    { command: '/balance', description: '💰 Check Balance (ቀሪ ሂሳብ)' },
    { command: '/deposit', description: '💵 Deposit (ገንዘብ ማስገባት)' },
    { command: '/withdrawal', description: '🏧 Withdrawal (ገንዘብ ማውጣት)' }
]);
