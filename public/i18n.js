// Interface language: Russian (source text) and English. Gettext style: the Russian string IS the key, so Russian needs no table
// and a missing English entry falls back to the Russian text. Server messages and content names go through the same table.
(function (g, f) { if (typeof module === 'object' && module.exports) module.exports = f(); else g.I18n = f(); })(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const EN = {
    // ---- general
    'Нет связи с сервером': 'No connection to the server',
    'Нет связи с сервером. Откройте игру через Telegram.': 'No connection to the server. Open the game from Telegram.',
    'PixiJS не загрузился (CDN недоступен).': 'PixiJS failed to load (CDN unavailable).',
    'Экспорт рига не найден (assets/male/rig, assets/female/rig).': 'Rig export not found (assets/male/rig, assets/female/rig).',
    'Закрыть': 'Close', 'Загрузка…': 'Loading…', 'Ошибка': 'Error', 'Назад': 'Back', 'Все': 'All', 'Недоступно': 'Unavailable',
    'Ошибка сервера': 'Server error', 'Не удалось': 'Failed',
    // ---- body parts / sliders
    'Голова': 'Head', 'Уши': 'Ears', 'Шея': 'Neck', 'Торс': 'Torso', 'Плечо': 'Upper arm', 'Предплечье': 'Forearm', 'Кисть': 'Hand', 'Бедро': 'Thigh', 'Голень': 'Shin', 'Стопа': 'Foot',
    'Пропорции тела': 'Body proportions', 'Ширина и длина каждой части. Меняется только при создании героя.': 'Width and length of each part. Can only be changed when the hero is created.',
    'Ширина': 'Width', 'Длина': 'Length', 'Сбросить пропорции': 'Reset proportions',
    // ---- classes
    'Дуэлянт': 'Duelist', 'Два одноручных меча': 'Two one-handed swords', 'Страж': 'Guardian', 'Меч и щит': 'Sword and shield', 'Берсерк': 'Berserker', 'Двуручный меч': 'Two-handed sword',
    'Оружие': 'Weapon', 'Щит': 'Shield', 'Вторая рука': 'Off hand',
    'В этом экспорте нет подходящего оружия для класса. В Unity включите нужные типы в «Weapon types» и экспортируйте заново.': 'This export has no suitable weapon for the class. In Unity enable the needed types in "Weapon types" and export again.',
    '♂ Мужской': '♂ Male', '♀ Женский': '♀ Female', 'Этот пол не экспортирован': 'This gender is not exported', 'Не экспортирован: ': 'Not exported: ',
    '. В Unity включите «Export BOTH genders» и экспортируйте снова (папки male/ и female/).': '. In Unity enable "Export BOTH genders" and export again (male/ and female/ folders).',
    // ---- slots
    'Волосы': 'Hair', 'Глаза': 'Eyes', 'Брови': 'Eyebrows', 'Рот': 'Mouth', 'Нос': 'Nose', 'Борода': 'Beard', 'Тип тела': 'Body type', 'Тату / аксессуар тела': 'Tattoo / body accessory',
    'Шлем': 'Helmet', 'Броня': 'Armor', 'Штаны': 'Pants', 'Обувь': 'Boots', 'Перчатки': 'Gloves', 'Правая рука': 'Right hand', 'Левая рука': 'Left hand', 'Плащ': 'Cape', 'Юбка': 'Skirt',
    'Сапоги': 'Boots', 'Тату': 'Tattoo', 'Амулет': 'Amulet', '— нет —': '— none —',
    // ---- home
    'Данжи': 'Dungeons', 'Подземелья': 'Dungeons', 'События': 'Events', 'Рынок': 'Market', 'АТП': 'ATP', 'Бои': 'Battles', 'Записи боёв': 'Battle log',
    ' ч ': ' h ', ' мин': ' min', 'Повторить · ': 'Repeat · ', 'Цель · ': 'Goal · ', 'Ур. ': 'Lv ', ' · БМ ': ' · Power ', ' · руна ': ' · rune ',
    'Цель': 'Goal', 'АФК-доход': 'Idle income', 'В БОЙ': 'FIGHT', 'Бой': 'Battle', 'Клан': 'Clan', 'Герой': 'Hero', 'Характеристики': 'Stats', 'Надеть лучшее': 'Equip best', 'Рейтинг': 'Rating',
    'Забрать': 'Collect', 'Забрать +': 'Collect +', ' / мин': ' / min', 'Хранилище полное — заберите': 'Storage full — collect it', 'До заполнения ': 'Full in ', ' опыта': ' XP', ' монет': ' coins',
    'Пока нечего собирать': 'Nothing to collect yet', 'Клан — скоро': 'Clan — coming soon', ' — скоро': ' — coming soon', ' (скоро)': ' (soon)',
    '+1 через ': '+1 in ', ' с': ' s', 'гоблин': 'goblin',
    'С возвращением!': 'Welcome back!', 'Пока вас не было ': 'You were away for ', 'Монеты': 'Coins', 'Опыт': 'XP', 'Руна': 'Rune', 'Предмет': 'Item', 'предмет': 'item', 'Кубки': 'Trophies',
    // ---- rating / leagues
    'Рейтинг арены': 'Arena rating', ' кубков': ' trophies', 'кубков · до «{l}» ещё {d}': 'trophies · {d} to “{l}”', 'кубков · высшая лига': 'trophies · top league', 'Пока пусто': 'Nothing here yet',
    'Бронза': 'Bronze', 'Серебро': 'Silver', 'Золото': 'Gold', 'Платина': 'Platinum', 'Алмаз': 'Diamond', 'Г': 'H',
    // ---- stats
    'Атака': 'Attack', 'Защита': 'Defense', 'Здоровье': 'Health', 'Скорость': 'Speed', 'Крит': 'Crit', 'Уклонение': 'Dodge', 'БМ': 'Power', '🔥 БМ': '🔥 Power',
    'Сила удара: чем выше, тем больше урон.': 'Strike force: the higher, the more damage.', 'Снижает урон от каждого удара врага.': 'Reduces damage from every enemy hit.',
    'Запас жизней: бой идёт, пока он не кончится.': 'Hit points: the fight lasts until they run out.', 'У кого выше — тот бьёт первым в раунде.': 'Whoever is higher strikes first in a round.',
    'Шанс критического удара (максимум 75%).': 'Critical hit chance (max 75%).', 'Шанс полностью избежать удара (максимум 60%).': 'Chance to avoid a hit completely (max 60%).',
    'Уровень ': 'Level ', ' · Кубки ': ' · Trophies ', 'Опыт ': 'XP ',
    // ---- runes
    'Руны': 'Runes', 'Постоянные бонусы к характеристикам. Выбери ячейку и руну.': 'Permanent stat bonuses. Pick a slot and a rune.', 'Пусто': 'Empty',
    'Рун пока нет — их дают за достижения и боссов': 'No runes yet — they are earned from achievements and bosses', 'Снять': 'Remove', 'Поставить': 'Equip',
    // ---- inventory
    'Уже надето лучшее': 'Best gear already equipped', 'Надето: ': 'Equipped: ', 'Не удалось надеть': 'Could not equip',
    'Нет подходящих предметов': 'No suitable items', 'Пусто — побеждай боссов, чтобы получить предметы': 'Empty — defeat bosses to get items',
    'в правую руку': 'right hand', 'в левую руку': 'left hand', 'на голову': 'head', 'на тело': 'body', 'на руки': 'hands', 'на ноги': 'legs', 'на ступни': 'feet', 'на спину': 'back',
    'На рынке': 'On the market', 'Надеть ': 'Equip to ', '🎨 Перекрасить': '🎨 Recolour', 'Грейд ': 'Grade ', ' · надето': ' · equipped',
    'Основной цвет': 'Main colour', 'Второй цвет': 'Second colour', 'Третий цвет': 'Third colour',
    'Применить': 'Apply', 'Исходные цвета': 'Original colours', 'Цвета сброшены': 'Colours reset', 'Предмет перекрашен': 'Item recoloured',
    'Удалить персонажа, предметы и весь прогресс и создать нового? Это нельзя отменить.': 'Delete the character, items and all progress and create a new one? This cannot be undone.',
    'Персонаж': 'Character', '↺ Создать персонажа заново': '↺ Create a new character', 'Без грейда': 'No grade',
    // ---- battle
    'КРИТ!': 'CRIT!', 'Мимо': 'Miss', 'Идёт бой…': 'Fighting…', 'Ещё бой': 'Fight again', 'Не хватает энергии': 'Not enough energy', 'Ошибка боя': 'Battle error',
    'Победа!': 'Victory!', 'Поражение': 'Defeat', 'Попробуйте ещё раз': 'Try again', '⚔️ Атака': '⚔️ Attack', 'Босс': 'Boss', 'Арена': 'Arena', ' р. · ': ' rd · ',
    'Боёв пока нет. Победи босса — запись появится здесь.': 'No battles yet. Defeat a boss and the record will appear here.', 'Воспроизвести': 'Replay', 'Запись не найдена': 'Record not found',
    'Запись боя · ': 'Battle replay · ', '▶ Ещё раз': '▶ Again', 'Ищем соперника…': 'Finding an opponent…', 'Сбежать': 'Flee', 'В инвентарь': 'To inventory', 'Продолжить': 'Continue',
    'Вы': 'You', 'В': 'Y', 'Противник': 'Opponent', 'П': 'O', 'FPS: вкл': 'FPS: on', 'FPS: выкл': 'FPS: off', 'скорость боя': 'battle speed', 'звук': 'sound',
    'Сначала загрузите экспорт': 'Load the export first',
    // ---- creator
    'Создание персонажа': 'Create your character', 'Класс': 'Class', 'Тело': 'Body', 'Лицо': 'Face', 'Причёска': 'Hair', 'Пол': 'Gender', 'Цвет кожи': 'Skin colour',
    '🎲 Случайно': '🎲 Random', 'Готово →': 'Done →', 'Ник героя (3–16 символов)': 'Hero nickname (3–16 characters)',
    'Не удалось создать героя': 'Could not create the hero', 'От 3 символов': 'At least 3 characters', 'Только буквы, цифры и _ - без @, ссылок и эмодзи': 'Letters, digits and _ - only; no @, links or emoji',
    '✓ Ник свободен': '✓ Nickname is available',
    // ---- goblin chatter
    'Ай, больно!': 'Ouch, that hurts!', 'Ой-ой-ой!': 'Oh no no no!', 'Моя голова!': 'My head!', 'За что?!': 'What for?!', 'Эй, аккуратнее!': 'Hey, careful!', 'Мамочки!': 'Mommy!',
    'Ай! Мои монетки!': 'Ouch! My coins!', 'Потише, а?': 'Easy there, huh?', 'Больно же!': 'That hurt!', 'Ууух!': 'Oooof!', 'Хе-хе!': 'Heh-heh!', 'Получай!': 'Take that!',
    'Моё!': 'Mine!', 'Не отдам!': 'Won’t give it back!', 'Иди сюда!': 'Come here!', 'Бе-бе-бе!': 'Nyah-nyah!', 'Рррр!': 'Grrr!', 'Ха!': 'Ha!', 'Ай!': 'Ouch!', 'Неплохо!': 'Not bad!', 'Держись!': 'Hold on!', 'Ещё разок!': 'One more time!',
    // ---- content names
    'Вожак гоблинов': 'Goblin Chief', 'Вожак волков': 'Wolf Alpha', 'Рыцарь-скелет': 'Skeleton Knight', 'Тёмный маг': 'Dark Mage', 'Огненный великан': 'Fire Giant',
    'Лесные тропы': 'Forest Trails', 'Руины': 'Ruins', 'Вулканическая цитадель': 'Volcanic Citadel',
    'Железная кожа': 'Iron Skin', 'Зоркий глаз': 'Keen Eye', 'Проворство': 'Agility', 'Живучесть': 'Vitality', 'Ярость': 'Fury', 'Дух гладиатора': 'Gladiator Spirit',
    'Первый шаг': 'First Step', 'Проведите первый бой': 'Fight your first battle', 'Гладиатор': 'Gladiator', 'Побеждайте игроков на арене': 'Defeat players in the arena',
    'Убийца боссов': 'Boss Slayer', 'Убейте боссов': 'Slay bosses', 'Коллекционер': 'Collector', 'Получите предметы экипировки': 'Collect equipment items',
    'Воин клана': 'Clan Warrior', 'Примите участие в клановых войнах': 'Take part in clan wars', 'Легенда арены': 'Arena Legend', 'Достигните рейтинга': 'Reach a rating of',
    'Меч': 'Sword', 'Кинжал': 'Dagger', 'Топор': 'Axe', 'Посох': 'Staff', 'Татуировка': 'Tattoo', 'Шрамы': 'Scars', 'Грязь и боевая краска': 'Dirt and war paint',
    // ---- server messages
    'Герой уже создан: внешность меняется только при создании': 'The hero is already created: appearance can only be changed at creation',
    'Некорректная сумма': 'Invalid amount', 'Выберите пол': 'Choose a gender', 'Неизвестный класс': 'Unknown class', 'Неверные цвета': 'Invalid colours', 'Неверный цвет': 'Invalid colour',
    'Неверный номер боя': 'Invalid battle id', 'Неверный элемент внешности': 'Invalid appearance item', 'Некорректная цена': 'Invalid price', 'Неверный размер': 'Invalid size',
    'Неверный цвет кожи': 'Invalid skin colour', 'Неверные параметры тела': 'Invalid body parameters', 'Предмет не подходит в этот слот': 'The item does not fit this slot',
    'Неверный соперник': 'Invalid opponent', 'Соперник недоступен': 'Opponent unavailable', 'Недавно купленный предмет нельзя сразу перепродать': 'A recently bought item cannot be resold right away',
    'Операция уже выполнена': 'Operation already done', 'Список соперников устарел, обновите': 'The opponent list is outdated, refresh it', 'Лот уже продан или снят': 'The listing is already sold or withdrawn',
    'Предмет недоступен': 'Item unavailable', 'Недостаточно средств': 'Not enough funds', 'Предмет выставлен на рынок': 'The item is listed on the market', 'Уже выставлен': 'Already listed',
    'Сначала победите предыдущего босса': 'Defeat the previous boss first', 'Этот ник уже занят': 'This nickname is already taken', 'Бой не найден': 'Battle not found', 'Босс не найден': 'Boss not found',
    'Сначала создайте героя': 'Create a hero first', 'Лот не найден или уже закрыт': 'Listing not found or already closed', 'Лот не найден': 'Listing not found', 'Игрок не найден': 'Player not found',
    'Этот предмет нельзя перекрашивать': 'This item cannot be recoloured', 'Перк не получен': 'Rune not obtained', 'Предмет не ваш': 'This item is not yours', 'Нельзя купить свой лот': 'You cannot buy your own listing',
    'Слишком много активных лотов': 'Too many active listings', 'Торговля доступна через ': 'Trading is available in ', 'Этот бой уже сыгран': 'This battle has already been played',
    'Слишком много сделок с этим игроком': 'Too many trades with this player', 'Четвёртая ячейка доступна с Premium': 'The fourth slot requires Premium', 'Нет такой ячейки': 'No such slot', 'Недоступно.': 'Unavailable.',
    'Ник слишком короткий (от 3 символов)': 'Nickname is too short (3+ characters)', 'Ник слишком длинный (до 16 символов)': 'Nickname is too long (up to 16 characters)',
    'Только буквы, цифры и _ - (без @, ссылок, эмодзи и прочих символов)': 'Letters, digits and _ - only (no @, links, emoji or other symbols)', 'В нике должны быть буквы': 'The nickname must contain letters',
    'Ссылки в нике запрещены': 'Links are not allowed in a nickname', 'Этот ник зарезервирован': 'This nickname is reserved', 'Ник содержит недопустимые слова': 'The nickname contains forbidden words',
    'Не хватает энергии.': 'Not enough energy.',
    // dungeon (tunnel run)
    'Подземелье': 'Dungeon', 'Рекорд: ': 'Best: ', 'Туннель': 'Tunnel', 'Ваше здоровье': 'Your health', 'Этаж ': 'Floor ', 'Добыча забега': 'Run loot', 'Следующий враг': 'Next enemy',
    'Сила ': 'Power ', 'ваша ': 'yours ', 'Элита': 'Elite', '⚔️ Вперёд': '⚔️ Forward', 'Забрать добычу и выйти': 'Take the loot and leave', 'Войти в подземелье': 'Enter the dungeon',
    'Здоровье не восстанавливается полностью между этажами. Погибнете — потеряете половину монет и опыта, предметы и руну. Выйти можно в любой момент: добыча достанется целиком.':
      'Health is not fully restored between floors. If you die you lose half of the coins and XP, and the items and the rune. You can leave at any time and keep all the loot.',
    'Добыча получена: ': 'Loot received: ', 'Вы погибли на этаже ': 'You died on floor ', 'Подземелье пройдено!': 'Dungeon cleared!', ' пройден': ' cleared', 'Сохранена половина монет и опыта': 'Half of the coins and XP kept',
    'Вся добыча получена': 'All loot received', 'Здоровье ': 'Health ', 'Дальше →': 'Next →', 'Ещё забег': 'Another run', 'К подземелью': 'Back to the dungeon', 'Пока пусто': 'Nothing yet',
    'Гоблин-разведчик': 'Goblin Scout', 'Лесной волк': 'Forest Wolf', 'Скелет-страж': 'Skeleton Guard', 'Тёмная послушница': 'Dark Acolyte', 'Страж туннеля': 'Tunnel Guardian', 'Король подземелья': 'Dungeon King',
    'Здоровье на исходе — решайте: идти дальше или выйти': 'Health is running low: keep going or leave', 'Впереди: ': 'Ahead: ',
    'Стартовый комплект': 'Starter kit', 'Боевой топор': 'Battle axe', 'Боевой молот': 'War hammer',
  'Краска': 'Paint', ' частей краски': ' paint parts', 'части': 'parts', 'Материалы': 'Materials',
  'Это было грубо!': 'That was rude!',
  'Я всё расскажу вождю!': 'I\'m telling the chief!',
  'Мои зелёные ушки!': 'My poor green ears!',
  'Ты что, серьёзно?!': 'Are you serious?!',
  'Я же маленький!': 'I\'m just a little guy!',
  'Хватит меня бить!': 'Stop hitting me!',
  'Ай, колено!': 'Ow, my knee!',
  'Я это запомню!': 'I\'ll remember this!',
  'Так нечестно!': 'That\'s not fair!',
  'Ну всё, я обиделся!': 'That\'s it, I\'m offended!',
  'Бока мои, бока!': 'My ribs, my ribs!',
  'Ой, в глазах звёздочки!': 'Oh, I see stars!',
  'Это мой выходной!': 'It\'s my day off!',
  'Позовите маму!': 'Somebody call my mom!',
  'Я вообще-то работаю!': 'I\'m working here!',
  'Эй! Я только причесался!': 'Hey! I just did my hair!',
  'Ай-яй-яй!': 'Aye-aye-aye!',
  'Пощады!': 'Mercy!',
  'Ты слишком сильный!': 'You\'re too strong!',
  'Ай! За ухо-то зачем?': 'Ow! Why the ear?!',
  'Хр-р... больно!': 'Grr... it hurts!',
  'Я упал бы, да не могу!': 'I\'d fall, but I can\'t!',
  'Мои зубы! Хотя... ладно.': 'My teeth! Well... whatever.',
  'Эй, это был мой любимый синяк!': 'Hey, that was my favourite bruise!',
  'Попробуй поймай!': 'Catch me if you can!',
  'Я самый страшный!': 'I\'m the scariest!',
  'Ха! Промахнулся!': 'Ha! You missed!',
  'Бойся меня!': 'Fear me!',
  'Тут всё моё!': 'Everything here is mine!',
  'Давай ещё раз!': 'Go on, again!',
  'Я тебя не боюсь!': 'I\'m not afraid of you!',
  'Ты слабак!': 'You\'re a wimp!',
  'Мой топор острее!': 'My axe is sharper!',
  'Хи-хи, щекотно!': 'Hee-hee, that tickles!',
  'Сейчас как дам!': 'I\'m gonna smack you!',
  'Ты видел мой замах?': 'Did you see my swing?',
  'Гоблины не сдаются!': 'Goblins never surrender!',
  'Ну давай, герой!': 'Come on, hero!',
  'Я тебя уложу!': 'I\'ll lay you out!',
  'Это мой мост!': 'This is my bridge!',
  'Платить будешь?': 'Gonna pay up?',
  'Мне не страшно!': 'I\'m not scared!',
  'Раз-два, получи!': 'One-two, take it!',
  'Ха-ха-ха!': 'Ha-ha-ha!',
  'Ты сегодня не завтракал?': 'Did you skip breakfast?',
  'Получи!': 'Take this!',
  'Ты быстрее, чем кажешься!': 'You\'re faster than you look!',
  'Не отвлекайся!': 'Keep your eyes open!',
  'Разминка!': 'Warm-up!',
  'Сильнее, чем я думал!': 'Stronger than I thought!',
  'Это всё, на что ты способен?': 'Is that all you\'ve got?',
  'Держи оборону!': 'Hold the line!',
  'Для тренировки сойдёт!': 'Good enough for practice!',
  'Хороший удар!': 'Nice hit!',
  'Давай без обид!': 'No hard feelings!',
  'Так держать!': 'Keep it up!',
  'Мимо, друг!': 'Missed, friend!', 'Зелье здоровья': 'Health potion', 'Эликсир ярости': 'Elixir of rage', 'Эликсир стойкости': 'Elixir of resilience',
  'Лечит ': 'Heals ', '% здоровья между боями подземелья.': '% health between dungeon fights.', ' на следующие бои: ': ' for the next fights: ', 'Используется в подземелье.': 'Used in the dungeon.', 'Использований за забег': 'Uses per run',
  'Лимит предметов на забег исчерпан': 'Item limit for this run reached', 'Нет такого предмета': 'You do not have this item', 'Здоровье уже полное': 'Health is already full', 'Неизвестный предмет': 'Unknown item', 'БМ': 'Power', 'Ур. ': 'Lv ', 'Вампиризм': 'Lifesteal', 'Крит. урон': 'Crit damage', 'БМ предмета': 'Item power',
  'Доля нанесённого урона, которая возвращается вам как здоровье.': 'Share of the damage you deal that comes back to you as health.', 'Дополнительный урон критического удара.': 'Extra damage of a critical hit.', 'Создать краску': 'Craft paint', 'Части краски': 'Paint parts', 'Тратится на перекраску предмета; каждая краска на предмете даёт бонус к характеристикам (+3% / +7% / +11%).': 'Spent on recolouring an item; each paint on an item boosts its stats (+3% / +7% / +11%).', 'Падают в АФК-режиме. ': 'They drop in AFK mode. ', ' частей = 1 краска.': ' parts = 1 paint.', 'Создана 1 краска': '1 paint crafted',
  'Перекраска тратит 1 краску. Цвета остаются на предмете.': 'Recolouring uses 1 paint. Colours stay on the item.',
  'Краски на предмете: ': 'Paints on item: ', 'следующая даёт +': 'the next gives +', 'к характеристикам': 'to stats', 'максимум, бонус +': 'maximum, bonus +',
  'У вас краски: ': 'Paint you have: ',
  'Нужна краска: собирайте части краски в АФК и создайте её': 'You need paint: collect paint parts while AFK and craft it',
  'Недостаточно частей краски': 'Not enough paint parts',
    'Загрузка подземелья…': 'Loading the dungeon…',
    'Забег уже идёт': 'A run is already in progress', 'Забег не начат': 'No run in progress',
  };
  const PREFIX = Object.keys(EN).filter(k => /[ :]$/.test(k) && k.length > 8);
  const norm = l => /^(ru|uk|be)/i.test(l || '') ? 'ru' : 'en';
  let lang = 'ru';
  try { lang = localStorage.getItem('hc_lang') || norm((typeof navigator !== 'undefined' && (navigator.languages && navigator.languages[0] || navigator.language)) || 'ru'); } catch (e) { }
  const missing = new Set();
  function tr(s, v) {
    if (typeof s !== 'string' || !s) return s;
    let out = s;
    if (lang === 'en') {
      out = EN[s];
      if (out === undefined) {
        const m = /^(.*?)( \[[^\]]+\])$/.exec(s);                       // "Меч [D]": translate the name, keep the grade tag
        if (m && EN[m[1]] !== undefined) out = EN[m[1]] + m[2];
        else { const p = PREFIX.find(k => s.startsWith(k)); out = p ? EN[p] + s.slice(p.length) : s; }
      }
      if (out === s && /[А-Яа-яЁё]/.test(s)) missing.add(s);
    }
    if (v) out = out.replace(/\{(\w+)\}/g, (_, k) => (v[k] === undefined ? '' : v[k]));
    return out;
  }
  function applyDom(root) {                                              // static markup: text nodes and the placeholder / title / aria-label attributes
    if (lang !== 'en' || typeof document === 'undefined') return;
    const w = document.createTreeWalker(root || document.body, NodeFilter.SHOW_TEXT, { acceptNode: n => /[А-Яа-яЁё]/.test(n.nodeValue) && !/^(SCRIPT|STYLE)$/.test(n.parentNode.nodeName) ? 1 : 2 });
    const nodes = []; while (w.nextNode()) nodes.push(w.currentNode);
    for (const n of nodes) { const raw = n.nodeValue, t = raw.trim(), x = tr(t); if (x !== t) n.nodeValue = raw.replace(t, x); }
    for (const a of ['placeholder', 'title', 'aria-label']) for (const e of (root || document.body).querySelectorAll('[' + a + ']')) { const v = e.getAttribute(a); if (/[А-Яа-яЁё]/.test(v)) e.setAttribute(a, tr(v)); }
  }
  function setLang(l) { try { localStorage.setItem('hc_lang', l); } catch (e) { } if (typeof location !== 'undefined') location.reload(); }
  return { tr, applyDom, setLang, get lang() { return lang; }, EN, missing, norm, locale: () => lang === 'en' ? 'en-GB' : 'ru-RU' };
});
