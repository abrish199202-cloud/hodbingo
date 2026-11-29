bot.onText(/\/start/, (msg) => {
    const chatId = msg.chat.id;
    // Get the user's name
    const firstName = msg.from.first_name; 

    // Create the special button that asks for the phone number
    const options = {
        reply_markup: {
            keyboard: [
                [{ text: "✅ Share Contact to Register", request_contact: true }] 
                // The request_contact: true is what forces Telegram to ask for the number!
            ],
            resize_keyboard: true,
            one_time_keyboard: true
        }
    };

    // Send the greeting and the button
    bot.sendMessage(
        chatId, 
        `Hello, ${firstName}! 👋\nPlease share your phone number to register your account:`, 
        options
    );
});
