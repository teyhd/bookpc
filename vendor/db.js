import mysql from 'mysql2'
import { createBookpcRentalService, firstSchoolRentalComputer } from './harmony-bookpc.js'
import { createPortalBookpcRouter } from './portal-bookpc.js'
import { createBookpcBattery } from './bookpc-battery.js'
let sets = {
    host: process.env.MDBHOST,
    user: process.env.MDBUSER,
    password: process.env.MDBPASSWORD,
    database: process.env.DBNAME,
    charset : 'utf8mb4_general_ci',
    waitForConnections: true,
    connectionLimit: 50,
    maxIdle: 50, // max idle connections, the default value is the same as `connectionLimit`
    idleTimeout: 60000, // idle connections timeout, in milliseconds, the default value 60000
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0
}
let usets = {
    host: process.env.MDBHOST,
    user: process.env.MDBUSER,
    password: process.env.MDBPASSWORD,
    database: process.env.DBUSER,
    charset : 'utf8mb4_general_ci',
    waitForConnections: true,
    connectionLimit: 50,
    maxIdle: 50, // max idle connections, the default value is the same as `connectionLimit`
    idleTimeout: 60000, // idle connections timeout, in milliseconds, the default value 60000
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0
}
const pool = mysql.createPool(sets).promise()
export { pool as bookpcPool }
const usr = mysql.createPool(usets).promise()
export const bookpcRentals = createBookpcRentalService(pool, { recordBatteryTimes: true })
export const bookpcBattery = createBookpcBattery(pool)

async function renterNames(ids) {
    const userIds = [...new Set(ids.filter(Boolean))];
    if (userIds.length === 0) return new Map();
    const [users] = await usr.query('SELECT id, name FROM users WHERE id IN (?)', [userIds]);
    return new Map(users.map(user => [Number(user.id), user.name]));
}

export const bookpcPortalRouter = () => createPortalBookpcRouter({
    rentals: bookpcRentals, inventory: pool, accounts: usr,
})

export async function getActiv(hours) {
    const query = `
    SELECT 
    DATE_FORMAT(event_time, '%Y-%m-%d %h:00') AS time_interval,
    SUM(CASE WHEN event_type = 'connected' THEN 1 ELSE 0 END) AS connects,
    SUM(CASE WHEN event_type = 'disconnected' THEN 1 ELSE 0 END) AS disconnects
    FROM device_history
    WHERE event_time > NOW() - INTERVAL ${hours} HOUR -- По умолчанию 24 часа
    AND device_id < 11
    GROUP BY time_interval
    ORDER BY time_interval;
    `;
    const[rows, fields] = await pool.query(query);
    return rows;
}

export async function getDevicesStory(deviceId) {
    const query = `
        SELECT event_type, event_time, old_ip, new_ip
        FROM device_history
        WHERE device_id = ${deviceId}
        ORDER BY event_time DESC
    `;
    const[rows, fields] = await pool.query(query);
    return rows;
}

export async function getDevicesInfo() {
    const query = `
        SELECT * FROM devices ORDER BY last_seen DESC;
    `;
    const[rows, fields] = await pool.query(query);
    return rows;
}
/*
export async function auth_user(login, pass){
    const qer = `SELECT * from users WHERE login='${login}' AND pass='${pass}'`
    const [rows, fields] = await pool.query(qer)
    return rows[0];
}
export async function get_users(userid){
    const qer = `SELECT * from users WHERE id=${userid}`
    const [rows, fields] = await pool.query(qer)
    return rows[0];
}*/
export async function get_status() {
    const qer = `
        SELECT s.*, computers.lapid AS computer_lapid
        FROM (
            SELECT lapid FROM story WHERE lapid >= ?
            UNION SELECT lapid FROM hosts WHERE lapid >= ?
        ) computers
        LEFT JOIN (
            SELECT story.*, ROW_NUMBER() OVER (
                PARTITION BY lapid ORDER BY (timestop = 0) DESC, timestart DESC, id DESC
            ) AS row_num FROM story WHERE lapid >= ?
        ) s ON s.lapid = computers.lapid AND s.row_num = 1
        ORDER BY computers.lapid;
    `;
    const [rows] = await pool.execute(qer, [firstSchoolRentalComputer, firstSchoolRentalComputer, firstSchoolRentalComputer]);
    const storyRows = rows.map(({ computer_lapid, row_num, ...row }) => ({ ...row, lapid: computer_lapid }));

    const names = await renterNames(storyRows.map(row => row.userid));
    return storyRows.map(s => ({
        ...s,
        name: names.get(Number(s.userid)) ?? null
    }));
}


export async function get_pc(){
    const qer = `SELECT lapid FROM story WHERE lapid >= ? UNION SELECT lapid FROM hosts WHERE lapid >= ? ORDER BY lapid;`
    const [rows] = await pool.execute(qer, [firstSchoolRentalComputer, firstSchoolRentalComputer])
    return rows;
}
export async function setcmd(lapid,cmd){
    for (let i = 0; i < lapid.length; i++) {
        const qer = `UPDATE hosts 
        SET cmd=${cmd}
        WHERE lapid=${lapid[i]};`    
       // console.log(qer);
        const [rows, fields] = await pool.query(qer)
    }
}
export async function get_info(){
    const qer = `SELECT * FROM hosts ORDER BY lapid;`
    const [rows, fields] = await pool.query(qer)
    let infst = ['Разблокирован','Заблокирвоан','Не известно']
    var cmd = ['Нет команды','Выключить','Перезагрузить','Заблокировать','Выйти из ПК','Обновить ПК','Убить LastSecur']
    for (let i = 0; i < rows.length; i++) {
        rows[i].times = formatUnixTime(rows[i].times)
        rows[i].lock = infst[rows[i].lock];
        rows[i].cmd = cmd[rows[i].cmd];
    }
    return rows;
}
function formatUnixTime(unixTime) {
    // Преобразование Unix time в миллисекунды
    var dateTime = new Date(unixTime * 1000);
    
    // Получение компонентов времени
    var day = dateTime.getDate();
    var month = dateTime.getMonth() + 1; // Месяцы в JavaScript начинаются с 0
    var year = dateTime.getFullYear();
    
    var hours = dateTime.getHours();
    var minutes = dateTime.getMinutes();
    var seconds = dateTime.getSeconds();
    
    // Добавление ведущих нулей при необходимости
    day = (day < 10) ? '0' + day : day;
    month = (month < 10) ? '0' + month : month;
    hours = (hours < 10) ? '0' + hours : hours;
    minutes = (minutes < 10) ? '0' + minutes : minutes;
    seconds = (seconds < 10) ? '0' + seconds : seconds;
    
    // Формирование строки в нужном формате
    var formattedTime = day + '.' + month + ' ' + hours + ':' + minutes + ':' + seconds;
    
    return formattedTime;
    }
export async function get_pc_story(id){
    if (id < firstSchoolRentalComputer) return [];
    const [[rows], battery] = await Promise.all([
        pool.execute('SELECT id, lapid, userid, timestart, timestop, kab, komm FROM story WHERE lapid = ? ORDER BY timestart, id', [id]),
        bookpcBattery.summaries(id),
    ]);
    const names = await renterNames(rows.map(row => row.userid));
    return rows.map(row => ({ ...row, name: names.get(Number(row.userid)) ?? null, battery: battery.get(Number(row.id)) }));
}

export async function get_rental_overview(){
    const { active, lowReturns, returnCoverage } = await bookpcBattery.rentalOverview();
    const names = await renterNames([...active, ...lowReturns].map(row => row.userId));
    const withName = ({ userId, ...row }) => ({ ...row, name: names.get(Number(userId)) ?? null });
    return { active: active.map(withName), lowReturns: lowReturns.map(withName), returnCoverage };
}

export async function take(userid,lapid,kab){
    return (await bookpcRentals.legacyRent(Number(userid), lapid, kab)).rental_id;
}

export async function rtake(userid,lapid,kab){
    return (await bookpcRentals.legacyRent(Number(userid), lapid, kab, true)).rental_id;
}

export async function retlap(_timestop,komm,lapid,userid){
    return bookpcRentals.legacyReturn(Number(userid), lapid, komm);
}
