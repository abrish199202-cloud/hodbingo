bot.on('contact', (msg) => {
    const chatId = msg.chat.id;
    const phoneNumber = msg.contact.phone_number;
    
    // Save the phone number to your database here!

    // Send the success message AND the Start Game button
    bot.sendMessage(
        chatId, 
        "✅ Registration successful!", 
        {
            reply_markup: {
                keyboard: [
                    [{ text: "🎮 Start Game" }] // This adds the button at the bottom
                ],
                resize_keyboard: true
            }
        }
    );
});
