const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { User, Role } = require('../../domain/access/User');
const { seed, SEED_PASSWORD } = require('../../seed');
const { hostingConfigErrors } = require('../../config');

const born = new Date('2005-03-14');
const hash = (p) => bcrypt.hashSync(p, 4);
const mk = (login, password, role = Role.USER) => new User({ nickname: login, login, email: `${login}@uni.ua`, passwordHash: hash(password), birthDate: born, role });

// Лише те, що потрібно seed для вже заповненої бази: користувачі в пам'яті, без файлів
function fakeRepos(users) {
  return {
    userRepository: {
      count: () => users.length,
      findByLogin: (login) => users.find((u) => u.login === login) || null,
      findByRole: (role) => users.find((u) => u.role === role) || null,
      update: () => {},
    },
    fileRepository: { findById: () => null },
  };
}
const passwordOf = (users, login) => users.find((u) => u.login === login).passwordHash;

test('SEED_ADMIN_PASSWORD замінює публічний пароль admin1 і superadmin, звичайні акаунти лишає з SEED_PASSWORD', () => {
  const users = [mk('anna_k', 'studyswap123'), mk('admin1', SEED_PASSWORD, Role.ADMIN), mk('superadmin', 'studyswap123', Role.SUPERADMIN)];
  seed(fakeRepos(users), { adminPassword: 'Secret-Admin-42' });
  assert.ok(bcrypt.compareSync(SEED_PASSWORD, passwordOf(users, 'anna_k')));
  assert.ok(bcrypt.compareSync('Secret-Admin-42', passwordOf(users, 'admin1')));
  assert.ok(bcrypt.compareSync('Secret-Admin-42', passwordOf(users, 'superadmin')));
});

test('пароль, який адмін змінив сам, seed не чіпає', () => {
  const users = [mk('superadmin', 'my-own-password', Role.SUPERADMIN)];
  const before = passwordOf(users, 'superadmin');
  seed(fakeRepos(users), { adminPassword: 'Secret-Admin-42' });
  assert.equal(passwordOf(users, 'superadmin'), before);
});

test('без SEED_ADMIN_PASSWORD адмінські акаунти отримують спільний SEED_PASSWORD', () => {
  const users = [mk('superadmin', 'studyswap123', Role.SUPERADMIN)];
  seed(fakeRepos(users));
  assert.ok(bcrypt.compareSync(SEED_PASSWORD, passwordOf(users, 'superadmin')));
});

test('на хостингу без JWT_SECRET і SEED_ADMIN_PASSWORD сервер не запускається, локально — так', () => {
  assert.deepEqual(hostingConfigErrors({}), []);
  assert.equal(hostingConfigErrors({ STATIC_DIR: '/app/public' }).length, 2);
  assert.equal(hostingConfigErrors({ STATIC_DIR: '/app/public', JWT_SECRET: 'x', SEED_ADMIN_PASSWORD: 'short' }).length, 1);
  assert.deepEqual(hostingConfigErrors({ STATIC_DIR: '/app/public', JWT_SECRET: 'x', SEED_ADMIN_PASSWORD: 'Secret-Admin-42' }), []);
});
