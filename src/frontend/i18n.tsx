import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { readStored, writeStored } from './lib/storage';

export type Lang = 'uk' | 'en';

export const LANGS: { code: Lang; label: string }[] = [
  { code: 'uk', label: 'UA' },
  { code: 'en', label: 'EN' },
];

const STORAGE_KEY = 'lang';

/* -------------------------------------------------------------------------- */
/*  Dictionaries                                                               */
/* -------------------------------------------------------------------------- */

const uk = {
  'app.tagline': 'Панель керування VPN',

  'action.cancel': 'Скасувати',
  'action.close': 'Закрити',
  'action.delete': 'Видалити',
  'action.copy': 'Копіювати',
  'action.copied': 'Скопійовано',
  'action.download': 'Завантажити .conf',
  'action.refresh': 'Оновити',
  'action.retry': 'Спробувати ще раз',
  'action.signOut': 'Вийти',

  'theme.label': 'Тема',
  'theme.system': 'Як у системі',
  'theme.light': 'Світла',
  'theme.dark': 'Темна',

  'auth.signIn': 'Увійти',
  'auth.authorizing': 'Перевіряємо сесію…',

  'pending.title': 'Обліковий запис очікує підтвердження',
  'pending.body':
    'Вітаємо, {username}. Заявку надіслано. Доступ з’явиться, щойно адміністратор сервера її підтвердить.',
  'pending.hint': 'Сторінку можна просто оновити пізніше — повторно реєструватися не потрібно.',

  'stats.devicesOnline': 'Пристроїв онлайн',
  'stats.sent': 'Надіслано',
  'stats.received': 'Отримано',
  'stats.uptime': 'Аптайм сервера',
  'stats.ofActive': 'з {count} активних',
  'stats.today': 'сьогодні',

  'tab.devices': 'Пристрої',
  'tab.users': 'Користувачі',
  'tab.settings': 'Налаштування',

  'devices.title': 'Мої пристрої',
  'devices.titleAdmin': 'Усі пристрої',
  'devices.subtitle': 'Кожен пристрій отримує власний ключ і його можна відкликати окремо.',
  'devices.add': 'Додати пристрій',
  'devices.emptyTitle': 'Пристроїв ще немає',
  'devices.emptyText':
    'Створіть перший пристрій, щоб отримати QR-код і конфігурацію для підключення.',
  'devices.emptyCta': 'Створити перший пристрій',

  'device.owner': 'Власник',
  'device.virtualIp': 'Внутрішня IP',
  'device.lastSeen': 'Остання активність',
  'device.sentToday': 'Надіслано сьогодні',
  'device.receivedToday': 'Отримано сьогодні',
  'device.month': 'За 30 днів',
  'device.transport': 'Транспорт',
  'device.masquerade': 'Маскування',
  'device.config': 'Конфігурація',
  'device.enable': 'Увімкнути',
  'device.locked': 'Адміністратор вимкнув цей пристрій', // cyrillic-ok
  'device.disable': 'Вимкнути',
  'device.lag': 'Лаги в дзвінках', // cyrillic-ok
  'device.lagHint': 'Те, що ви говорите, доходить уривками. Сайти працюють як зазвичай. Скидається після перезапуску сервера.', // cyrillic-ok
  'lag.off': 'Вимк.', // cyrillic-ok
  'lag.light': 'Легкі', // cyrillic-ok
  'lag.heavy': 'Сильні', // cyrillic-ok
  'lag.broken': 'Розвал', // cyrillic-ok
  'device.deleteTitle': 'Видалити пристрій',
  'device.deleteConfirm':
    'Видалити «{name}»? Доступ буде відкликано негайно, а конфігурацію не вдасться відновити.',

  'status.online': 'Онлайн',
  'status.offline': 'Офлайн',
  'status.disabled': 'Вимкнено',
  'status.enabled': 'Увімкнено',
  'status.pending': 'Очікує',
  'status.approved': 'Підтверджено',
  'status.rejected': 'Відхилено',

  'newDevice.title': 'Новий пристрій',
  'newDevice.name': 'Назва',
  'newDevice.namePlaceholder': 'напр. Телефон, Робочий ноутбук',
  'newDevice.protocol': 'Протокол',
  'newDevice.hintWg':
    'Швидкий повний тунель. Найкращий вибір для мереж, де трафік не фільтрують.',
  'newDevice.hintVless':
    'Маскується під звичайний TLS. Повільніший за WireGuard, але проходить там, де є DPI-фільтрація.',
  'newDevice.submit': 'Створити',

  'config.title': 'Конфігурація · {name}',
  'config.scanWg': 'Відскануйте код у застосунку WireGuard.',
  'config.scanVless': 'Відскануйте код у Hiddify, v2rayNG, Streisand або Happ.',
  'config.textWg': 'Або скопіюйте вміст у файл wireguard.conf:',
  'config.textVless': 'Або скопіюйте це посилання vless:// у свій клієнт:',
  'config.generatingQr': 'Генеруємо QR-код…',
  'config.loadingText': 'Завантажуємо конфігурацію…',
  'config.showKey': 'Показати ключі', // cyrillic-ok
  'config.hideKey': 'Сховати ключі', // cyrillic-ok

  'users.title': 'Користувачі',
  'users.colUser': 'Користувач',
  'users.colRole': 'Роль',
  'users.colStatus': 'Статус',
  'users.colCreated': 'Зареєстровано',
  'users.you': 'це ви',
  'users.approve': 'Підтвердити',
  'users.reject': 'Відхилити',
  'users.revoke': 'Відкликати доступ',
  'users.reapprove': 'Відновити доступ',
  'users.deleteTitle': 'Видалити користувача',
  'users.deleteConfirm':
    'Видалити «{name}»? Усі пристрої цього користувача будуть видалені негайно.',

  'role.admin': 'Адміністратор',
  'role.user': 'Користувач',

  'settings.title': 'Налаштування сервера',
  'settings.subtitle': 'Зміни застосовуються до інтерфейсу WireGuard одразу після збереження.',
  'settings.networkTitle': 'Мережа',
  'settings.networkSub': 'Як клієнти знаходять цей сервер.',
  'settings.endpoint': 'Публічна адреса',
  'settings.endpointHint': 'Домен або IP вашого VPS, до якого підключаються клієнти.',
  'settings.port': 'Порт WireGuard',
  'settings.iface': 'Зовнішній інтерфейс',
  'settings.ifaceHint': 'Мережевий інтерфейс VPS для правил NAT — напр. eth0 або ens3.',
  'settings.routingTitle': 'Підмережа та маршрутизація',
  'settings.routingSub': 'Адресний простір, який видається клієнтам.',
  'settings.subnet': 'Підмережа (CIDR)',
  'settings.dns': 'DNS для клієнтів',
  'settings.dnsHint': 'Через кому. Ці сервери потраплять у клієнтські конфігурації.',
  'settings.save': 'Зберегти та застосувати',
  'settings.saving': 'Застосовуємо…',

  'settings.quota': 'Ліміт пристроїв на акаунт',
  'settings.quotaHint':
    'Скільки пристроїв може створити звичайний користувач. Адміністраторів не обмежує. Це головний запобіжник, бо реєстрація відкрита.',
  'system.title': 'Стан системи',
  'system.sub': 'Показники хоста, на якому працює сервер.',
  'system.load': 'Середнє навантаження (1 хв)',
  'system.memory': 'Пам’ять',
  'system.uptime': 'Аптайм',
  'system.storageTitle': 'Розгортання',
  'system.storageSub': 'Де зберігаються конфігурації та скільки їх.',
  'system.configPath': 'Файл конфігурації',
  'system.users': 'Користувачів',
  'system.devices': 'Профілів пристроїв',


  'time.never': 'Ніколи',
  'time.justNow': 'Щойно',
  'time.secondsAgo': '{n} с тому',
  'time.minutesAgo': '{n} хв тому',
  'time.hoursAgo': '{n} год тому',
  'time.daysAgo': '{n} д тому',
  'unit.days': 'д',
  'unit.hours': 'год',
  'unit.minutes': 'хв',
  'unit.sep': ' ',
  'bytes.units': 'Б,КБ,МБ,ГБ,ТБ',

  'error.deviceLimit': 'Досягнуто ліміт — до {limit} пристроїв на акаунт. Видаліть непотрібний, щоб додати новий.',
  'error.generic': 'Щось пішло не так. Спробуйте ще раз.',
  'error.network': 'Не вдалося зв’язатися з сервером.',

  /* Server-side messages, keyed by the exact English string the API returns. */
  'settings.realityTitle': 'VLESS + REALITY',
  'settings.realitySub': 'Як маскується другий протокол цього вузла.',
  'settings.realityPort': 'Порт REALITY',
  'settings.realityPortHint': 'TCP-порт для VLESS. Має бути відкритий на VPS і опублікований контейнером.',
  'settings.realityDest': 'Ціль маскування',
  'settings.realityDestHint': 'Наш TLS-сервер зі справжнім сертифікатом для SNI нижче, куди йдуть чужі рукостискання — напр. caddy:443.', // cyrillic-ok: the uk dictionary
  'settings.realitySni': 'SNI',
  'settings.realitySniHint': 'Імʼя, яке клієнт показує в TLS. Зазвичай збігається з ціллю маскування, без порту.',
  'settings.realityKeysTitle': 'Ключі REALITY',
  'settings.realityKeysSub': 'Приватний ключ не залишає сервер і в панелі не показується.',
  'settings.realityShortId': 'Short ID',
  'settings.realityShortIdHint': 'До 16 шістнадцяткових символів, парна кількість. Порожнє поле — приймати будь-який.',
  'settings.realityPbk': 'Публічний ключ',
  'settings.realityPbkHint': 'Обчислюється з приватного ключа і вже входить у кожне посилання vless://.',
  'settings.realityWarning':
    'Зміна цих полів перезапускає Xray і розриває активні VLESS-зʼєднання. Посилання vless:// лишаються дійсними, окрім випадку зміни порту.',
  'srv.You cannot change your own account status':
    'Не можна змінити статус власного облікового запису.', // cyrillic-ok
  'srv.An admin disabled this device': 'Адміністратор вимкнув цей пристрій.', // cyrillic-ok
  'srv.You cannot delete your own admin account':
    'Не можна видалити власний обліковий запис.',
  'srv.Server settings updated and applied successfully':
    'Налаштування збережено й застосовано.',
  'srv.The VPN subnet is full': 'На сервері закінчилися вільні адреси. Напишіть адміністратору.',
  'srv.Device limit must be between 1 and 253': 'Ліміт пристроїв має бути від 1 до 253.',
  'srv.Access denied': 'Доступ заборонено.',
  'srv.Your account is not active.': 'Ваш акаунт неактивний. Зверніться до адміністратора.',
  'srv.Invalid account status': 'Недопустимий статус акаунта.',
  'srv.Subnet must look like 10.8.0.1/24': 'Підмережа має бути у форматі 10.8.0.1/24.',
  'srv.Endpoint must be a host name or IP address': 'Точка входу має бути доменом або IP-адресою.',
  'srv.DNS must be a comma-separated list of IP addresses':
    'DNS має бути списком IP-адрес через кому.',
  'srv.Network interface name is not valid': 'Некоректна назва мережевого інтерфейсу.',
  'srv.Port must be between 1 and 65535': 'Порт має бути в межах від 1 до 65535.',
  'srv.REALITY SNI must be a host name': 'SNI має бути доменним іменем.',
  'srv.REALITY short ID must be up to 16 hex characters, in pairs':
    'Short ID має містити до 16 шістнадцяткових символів, парну кількість.',
  'srv.That port is already in use by this server':
    'Цей порт уже зайнятий іншою службою цього сервера.',
  'srv.Authentication failed': 'Не вдалося перевірити сесію. Спробуйте ще раз.',
  'srv.Admin privileges required': 'Потрібні права адміністратора.',
  'srv.Device limit reached': 'Ви досягли ліміту пристроїв на акаунт.',
  'srv.Protocol must be either wg or vless': 'Протокол має бути wg або vless.',
  'srv.Invalid status. Must be enabled or disabled':
    'Недопустимий стан. Має бути «увімкнено» або «вимкнено».',
  'srv.Not found': 'Не знайдено.',
  'srv.User not found': 'Користувача не знайдено.',
  'srv.VPN configuration not found': 'Конфігурацію не знайдено.',
  'srv.User updated successfully': 'Користувача оновлено.',
  'srv.User and associated VPN profiles deleted successfully':
    'Користувача та його конфігурації видалено.',
  'srv.VPN configuration deleted successfully': 'Конфігурацію видалено.',
  'srv.Failed to retrieve users': 'Не вдалося завантажити список користувачів.',
  'srv.Failed to update user': 'Не вдалося оновити користувача.',
  'srv.Failed to delete user': 'Не вдалося видалити користувача.',
  'srv.Failed to retrieve VPN configurations': 'Не вдалося завантажити список пристроїв.',
  'srv.Failed to create VPN configuration': 'Не вдалося створити конфігурацію.',
  'srv.Failed to update VPN configuration': 'Не вдалося оновити конфігурацію.',
  'srv.Failed to set lag': 'Не вдалося змінити лаги.', // cyrillic-ok
  'srv.Lag works only on WireGuard devices': 'Лаги працюють лише на пристроях WireGuard.', // cyrillic-ok
  'srv.Failed to delete VPN configuration': 'Не вдалося видалити конфігурацію.',
  'srv.Failed to generate config text': 'Не вдалося сформувати конфігурацію.',
  'srv.Failed to generate QR Code': 'Не вдалося сформувати QR-код.',
  'srv.Failed to retrieve server settings': 'Не вдалося завантажити налаштування сервера.',
  'srv.Failed to update server settings': 'Не вдалося застосувати налаштування сервера.',
  'srv.Failed to retrieve status': 'Не вдалося завантажити стан сервера.',
  'auth.signInTitle': 'Вхід',
  'auth.signInSub': 'Власний вузол WireGuard і VLESS\u00a0·\u00a0REALITY.',
  'auth.username': 'Імʼя користувача',
  'auth.password': 'Пароль',
  'auth.or': 'або',
  'auth.signInSso': 'Увійти через SSO',
  'auth.loadingMethods': 'Завантажуємо способи входу…',
  'auth.configFailed': 'Не вдалося дізнатися, як увійти на цей вузол.',
  'auth.wrongCredentials': 'Неправильне імʼя користувача або пароль.',
  'auth.rateLimited': 'Забагато невдалих спроб. Спробуйте за {minutes} хв.',
  'auth.ssoError.unavailable': 'Вхід через SSO тимчасово недоступний. Спробуйте за хвилину.',
  'auth.ssoError.denied': 'Постачальник входу не надав доступу.',
  'auth.ssoError.expired': 'Сеанс входу завершився. Почніть вхід заново.',
  'auth.ssoError.failed': 'Не вдалося увійти. Спробуйте ще раз.',
  'auth.ssoError.disabled': 'Цей акаунт вимкнув адміністратор вузла.',
  'users.colActions': 'Дії',
  'users.subtitle': 'Схвалюйте запити й відкликайте доступ. Ролі приходять від постачальника входу.',
  'srv.Not signed in': 'Сесія завершилась. Увійдіть знову.',
  'srv.Wrong username or password': 'Неправильне імʼя користувача або пароль.',
  'srv.Too many failed sign-ins. Try again later.': 'Забагато невдалих спроб входу. Спробуйте пізніше.',
  'srv.Roles come from the identity provider': 'Ролі приходять від постачальника входу.',
  'srv.The local admin account cannot be changed here': 'Локальний акаунт адміністратора тут змінити не можна.',
  'srv.The local admin account cannot be deleted': 'Локальний акаунт адміністратора видалити не можна.',
  'srv.REALITY target must look like www.example.com:443': 'Ціль REALITY має виглядати як www.example.com:443.',
  'srv.A device name of 2 to 48 characters, without control characters, is required':
    'Назва пристрою: від 2 до 48 символів, без керівних символів.',
};

type Key = keyof typeof uk;

const en: Record<Key, string> = {
  'app.tagline': 'VPN control panel',

  'action.cancel': 'Cancel',
  'action.close': 'Close',
  'action.delete': 'Delete',
  'action.copy': 'Copy',
  'action.copied': 'Copied',
  'action.download': 'Download .conf',
  'action.refresh': 'Refresh',
  'action.retry': 'Try again',
  'action.signOut': 'Sign out',

  'theme.label': 'Theme',
  'theme.system': 'System',
  'theme.light': 'Light',
  'theme.dark': 'Dark',

  'auth.signIn': 'Sign in',
  'auth.authorizing': 'Checking your session…',

  'pending.title': 'Account awaiting approval',
  'pending.body':
    'Hi {username}, your request has been sent. Access opens as soon as a server administrator approves it.',
  'pending.hint': 'Just reload this page later — there is no need to register again.',

  'stats.devicesOnline': 'Devices online',
  'stats.sent': 'Sent',
  'stats.received': 'Received',
  'stats.uptime': 'Server uptime',
  'stats.ofActive': 'of {count} active',
  'stats.today': 'today',

  'tab.devices': 'Devices',
  'tab.users': 'Users',
  'tab.settings': 'Settings',

  'devices.title': 'My devices',
  'devices.titleAdmin': 'All devices',
  'devices.subtitle': 'Every device gets its own key and can be revoked on its own.',
  'devices.add': 'Add device',
  'devices.emptyTitle': 'No devices yet',
  'devices.emptyText':
    'Create your first device to get a QR code and a connection config.',
  'devices.emptyCta': 'Create first device',

  'device.owner': 'Owner',
  'device.virtualIp': 'Internal IP',
  'device.lastSeen': 'Last seen',
  'device.sentToday': 'Sent today',
  'device.receivedToday': 'Received today',
  'device.month': 'Last 30 days',
  'device.transport': 'Transport',
  'device.masquerade': 'Masquerade',
  'device.config': 'Config',
  'device.enable': 'Enable',
  'device.locked': 'An admin turned this device off',
  'device.disable': 'Disable',
  'device.lag': 'Call lag',
  'device.lagHint': 'What you say reaches others in pieces. Websites work as usual. Resets when the server restarts.',
  'lag.off': 'Off',
  'lag.light': 'Light',
  'lag.heavy': 'Heavy',
  'lag.broken': 'Broken',
  'device.deleteTitle': 'Delete device',
  'device.deleteConfirm':
    'Delete “{name}”? Access is revoked immediately and the config cannot be recovered.',

  'status.online': 'Online',
  'status.offline': 'Offline',
  'status.disabled': 'Disabled',
  'status.enabled': 'Enabled',
  'status.pending': 'Pending',
  'status.approved': 'Approved',
  'status.rejected': 'Rejected',

  'newDevice.title': 'New device',
  'newDevice.name': 'Name',
  'newDevice.namePlaceholder': 'e.g. Phone, Work laptop',
  'newDevice.protocol': 'Protocol',
  'newDevice.hintWg': 'Fast full tunnel. The right default on networks that do not filter traffic.',
  'newDevice.hintVless':
    'Disguised as ordinary TLS. Slower than WireGuard, but gets through DPI filtering.',
  'newDevice.submit': 'Create',

  'config.title': 'Config · {name}',
  'config.scanWg': 'Scan this code in the WireGuard app.',
  'config.scanVless': 'Scan this code in Hiddify, v2rayNG, Streisand or Happ.',
  'config.textWg': 'Or copy the contents into a wireguard.conf file:',
  'config.textVless': 'Or copy this vless:// link into your client:',
  'config.generatingQr': 'Generating QR code…',
  'config.loadingText': 'Loading config…',
  'config.showKey': 'Show keys',
  'config.hideKey': 'Hide keys',

  'users.title': 'Users',
  'users.colUser': 'User',
  'users.colRole': 'Role',
  'users.colStatus': 'Status',
  'users.colCreated': 'Registered',
  'users.you': 'you',
  'users.approve': 'Approve',
  'users.reject': 'Reject',
  'users.revoke': 'Revoke access',
  'users.reapprove': 'Restore access',
  'users.deleteTitle': 'Delete user',
  'users.deleteConfirm': 'Delete “{name}”? All of their devices are deleted immediately.',

  'role.admin': 'Admin',
  'role.user': 'User',

  'settings.title': 'Server settings',
  'settings.subtitle': 'Changes are applied to the WireGuard interface as soon as you save.',
  'settings.networkTitle': 'Network',
  'settings.networkSub': 'How clients reach this server.',
  'settings.endpoint': 'Public endpoint',
  'settings.endpointHint': 'The domain or IP of your VPS that clients connect to.',
  'settings.port': 'WireGuard port',
  'settings.iface': 'External interface',
  'settings.ifaceHint': 'The VPS network interface used for NAT rules — e.g. eth0 or ens3.',
  'settings.routingTitle': 'Subnet and routing',
  'settings.routingSub': 'The address space handed out to clients.',
  'settings.subnet': 'Subnet (CIDR)',
  'settings.dns': 'Client DNS',
  'settings.dnsHint': 'Comma-separated. These land in every client config.',
  'settings.save': 'Save and apply',
  'settings.saving': 'Applying…',

  'settings.quota': 'Devices per account',
  'settings.quotaHint':
    'How many devices a regular user may create. Admins are exempt. This is the main brake, since registration is open.',
  'system.title': 'System health',
  'system.sub': 'Metrics from the host running the server.',
  'system.load': 'Load average (1m)',
  'system.memory': 'Memory',
  'system.uptime': 'Uptime',
  'system.storageTitle': 'Deployment',
  'system.storageSub': 'Where configs live and how many there are.',
  'system.configPath': 'Config file',
  'system.users': 'Users',
  'system.devices': 'Device profiles',


  'time.never': 'Never',
  'time.justNow': 'Just now',
  'time.secondsAgo': '{n}s ago',
  'time.minutesAgo': '{n}m ago',
  'time.hoursAgo': '{n}h ago',
  'time.daysAgo': '{n}d ago',
  'unit.days': 'd',
  'unit.hours': 'h',
  'unit.minutes': 'm',
  'unit.sep': '',
  'bytes.units': 'B,KB,MB,GB,TB',

  'error.deviceLimit': 'Limit reached — up to {limit} devices per account. Remove one to add another.',
  'error.generic': 'Something went wrong. Please try again.',
  'error.network': 'Could not reach the server.',

  'settings.realityTitle': 'VLESS + REALITY',
  'settings.realitySub': 'How this node\u2019s second protocol disguises itself.',
  'settings.realityPort': 'REALITY port',
  'settings.realityPortHint': 'The TCP port VLESS listens on. It has to be open on the VPS and published by the container.',
  'settings.realityDest': 'Masquerade target',
  'settings.realityDestHint': 'Our own TLS server with a real certificate for the SNI below, where foreign handshakes go \u2014 e.g. caddy:443.',
  'settings.realitySni': 'SNI',
  'settings.realitySniHint': 'The name the client presents in TLS. Usually the masquerade target without its port.',
  'settings.realityKeysTitle': 'REALITY keys',
  'settings.realityKeysSub': 'The private key never leaves the server and is not shown here.',
  'settings.realityShortId': 'Short ID',
  'settings.realityShortIdHint': 'Up to 16 hex characters, in pairs. Leave empty to accept any.',
  'settings.realityPbk': 'Public key',
  'settings.realityPbkHint': 'Derived from the private key, and already part of every vless:// link.',
  'settings.realityWarning':
    'Changing these restarts Xray and drops live VLESS connections. Existing vless:// links stay valid unless you move the port.',
  'srv.You cannot change your own account status':
    'You cannot change the status of your own account.',
  'srv.An admin disabled this device': 'An admin turned this device off.',
  'srv.You cannot delete your own admin account': 'You cannot delete your own account.',
  'srv.Server settings updated and applied successfully':
    'Settings saved and applied.',
  'srv.The VPN subnet is full': 'The server has run out of free addresses. Contact the administrator.',
  'srv.Device limit must be between 1 and 253': 'The device limit must be between 1 and 253.',
  'srv.Access denied': 'Access denied.',
  'srv.Your account is not active.': 'Your account is not active. Contact the administrator.',
  'srv.Invalid account status': 'That account status is not allowed.',
  'srv.Subnet must look like 10.8.0.1/24': 'The subnet must look like 10.8.0.1/24.',
  'srv.Endpoint must be a host name or IP address':
    'The endpoint must be a host name or an IP address.',
  'srv.DNS must be a comma-separated list of IP addresses':
    'DNS must be a comma-separated list of IP addresses.',
  'srv.Network interface name is not valid': 'That network interface name is not valid.',
  'srv.Port must be between 1 and 65535': 'The port must be between 1 and 65535.',
  'srv.REALITY SNI must be a host name': 'The SNI must be a host name.',
  'srv.REALITY short ID must be up to 16 hex characters, in pairs':
    'The short ID must be up to 16 hex characters, in pairs.',
  'srv.That port is already in use by this server':
    'That port is already taken by another service on this server.',
  'srv.Authentication failed': 'Your session could not be checked. Try again.',
  'srv.Admin privileges required': 'This needs administrator privileges.',
  'srv.Device limit reached': 'You have reached the device limit for this account.',
  'srv.Protocol must be either wg or vless': 'The protocol must be wg or vless.',
  'srv.Invalid status. Must be enabled or disabled':
    'That state is not allowed. It must be enabled or disabled.',
  'srv.Not found': 'Not found.',
  'srv.User not found': 'That user does not exist.',
  'srv.VPN configuration not found': 'That configuration does not exist.',
  'srv.User updated successfully': 'User updated.',
  'srv.User and associated VPN profiles deleted successfully':
    'The user and their configurations were deleted.',
  'srv.VPN configuration deleted successfully': 'Configuration deleted.',
  'srv.Failed to retrieve users': 'The user list could not be loaded.',
  'srv.Failed to update user': 'That user could not be updated.',
  'srv.Failed to delete user': 'That user could not be deleted.',
  'srv.Failed to retrieve VPN configurations': 'Your devices could not be loaded.',
  'srv.Failed to create VPN configuration': 'The configuration could not be created.',
  'srv.Failed to update VPN configuration': 'The configuration could not be updated.',
  'srv.Failed to set lag': 'The lag could not be changed.',
  'srv.Lag works only on WireGuard devices': 'Lag works only on WireGuard devices.',
  'srv.Failed to delete VPN configuration': 'The configuration could not be deleted.',
  'srv.Failed to generate config text': 'The configuration could not be generated.',
  'srv.Failed to generate QR Code': 'The QR code could not be generated.',
  'srv.Failed to retrieve server settings': 'The server settings could not be loaded.',
  'srv.Failed to update server settings': 'The server settings could not be applied.',
  'srv.Failed to retrieve status': 'The server status could not be loaded.',
  'auth.signInTitle': 'Sign in',
  'auth.signInSub': 'A self-hosted WireGuard and VLESS\u00a0·\u00a0REALITY node.',
  'auth.username': 'Username',
  'auth.password': 'Password',
  'auth.or': 'or',
  'auth.signInSso': 'Sign in with SSO',
  'auth.loadingMethods': 'Loading sign-in options…',
  'auth.configFailed': 'Could not find out how to sign in to this node.',
  'auth.wrongCredentials': 'Wrong username or password.',
  'auth.rateLimited': 'Too many failed attempts. Try again in {minutes} min.',
  'auth.ssoError.unavailable': 'SSO sign-in is temporarily unavailable. Try again in a minute.',
  'auth.ssoError.denied': 'The identity provider did not grant access.',
  'auth.ssoError.expired': 'The sign-in session expired. Start again.',
  'auth.ssoError.failed': 'Could not sign you in. Please try again.',
  'auth.ssoError.disabled': 'This account has been disabled by the node administrator.',
  'users.colActions': 'Actions',
  'users.subtitle': 'Approve requests and revoke access. Roles come from your identity provider.',
  'srv.Not signed in': 'Your session has ended. Sign in again.',
  'srv.Wrong username or password': 'Wrong username or password.',
  'srv.Too many failed sign-ins. Try again later.': 'Too many failed sign-ins. Try again later.',
  'srv.Roles come from the identity provider': 'Roles come from your identity provider.',
  'srv.The local admin account cannot be changed here': 'The local admin account cannot be changed here.',
  'srv.The local admin account cannot be deleted': 'The local admin account cannot be deleted.',
  'srv.REALITY target must look like www.example.com:443': 'The REALITY target must look like www.example.com:443.',
  'srv.A device name of 2 to 48 characters, without control characters, is required':
    'A device name needs 2 to 48 characters, without control characters.',
};

const DICTS: Record<Lang, Record<Key, string>> = { uk, en };

/** The error boundary's strings: plain data, usable when the provider itself has failed. */
export const FALLBACK_COPY: Record<Lang, Record<string, string>> = {
  uk: {
    title: 'Панель не змогла відмалюватися',
    body:
      'Сталася помилка в інтерфейсі. Ваші пристрої та підключення це не зачіпає — VPN працює незалежно від цієї сторінки.',
    reload: 'Перезавантажити',
    reset: 'Очистити дані та вийти',
    details: 'Технічні деталі',
  },
  en: {
    title: 'The panel failed to render',
    body:
      'Something in the interface threw an error. Your devices and connections are unaffected — the VPN runs independently of this page.',
    reload: 'Reload',
    reset: 'Clear local data and sign out',
    details: 'Technical details',
  },
};


/* -------------------------------------------------------------------------- */
/*  Context                                                                    */
/* -------------------------------------------------------------------------- */

export type Translate = (key: Key, vars?: Record<string, string | number>) => string;

interface I18nValue {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: Translate;
  /** Renders an API `message` through the dictionary, falling back to the raw text. */
  tServer: (message?: string) => string;
}

const I18nContext = createContext<I18nValue | null>(null);

/** Exported so the error boundary can pick a language without the context. */
export function detectLang(): Lang {
  const stored = readStored(STORAGE_KEY);
  if (stored === 'uk' || stored === 'en') return stored;
  return navigator.language?.toLowerCase().startsWith('uk') ? 'uk' : 'en';
}

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<Lang>(detectLang);

  const setLang = useCallback((next: Lang) => {
    writeStored(STORAGE_KEY, next);
    setLangState(next);
  }, []);

  // Reflecting the language onto <html> is a DOM write, so it belongs in an
  // effect. Doing it in the render body made rendering impure, and left the
  // attribute stale under StrictMode's double render.
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const value = useMemo<I18nValue>(() => {
    const dict = DICTS[lang];

    const t: Translate = (key, vars) => {
      const template = dict[key] ?? key;
      if (!vars) return template;
      return template.replace(/\{(\w+)\}/g, (match, name) =>
        name in vars ? String(vars[name]) : match
      );
    };

    const tServer = (message?: string) => {
      if (!message) return t('error.generic');
      const key = `srv.${message.trim()}` as Key;
      return dict[key] ?? message;
    };

    return { lang, setLang, t, tServer };
  }, [lang, setLang]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n must be used inside <I18nProvider>');
  return ctx;
}
