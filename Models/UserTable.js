const database = require("../Database/db");

async function createUserTable() {
  try {
    const query = `
            CREATE TABLE IF NOT EXISTS users (
                id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
                name VARCHAR(100) NOT NULL CHECK (char_length(name) >= 3),
                email VARCHAR(100) UNIQUE NOT NULL,
                password TEXT NOT NULL,
                role VARCHAR(10) DEFAULT 'User' CHECK (role IN ('User', 'Admin','Vendor')),
                avatar JSONB DEFAULT NULL,
                reset_password_token TEXT DEFAULT NULL,
                reset_password_expire TIMESTAMP DEFAULT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
    await database.query(query);

    // Store (shop) details for vendors. Safe to run every time:
    // existing tables just get the new columns, existing data is untouched.
    await database.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS store_name VARCHAR(60) DEFAULT NULL,
        ADD COLUMN IF NOT EXISTS store_description VARCHAR(300) DEFAULT NULL,
        ADD COLUMN IF NOT EXISTS store_city VARCHAR(60) DEFAULT NULL,
        ADD COLUMN IF NOT EXISTS store_logo JSONB DEFAULT NULL;
    `);

    console.log("Users table created successfully");
  } catch (error) {
    console.log("Error creating user table:", error);
    process.exit(1);
  }
}

module.exports = createUserTable;