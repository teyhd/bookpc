-- Load only into the isolated bookpc_harmony_test database, then apply bookpc-harmony.sql.
CREATE TABLE hosts (
  id INT NOT NULL AUTO_INCREMENT,
  lapid INT,
  PRIMARY KEY (id),
  KEY lapid (lapid)
) ENGINE=InnoDB;

CREATE TABLE story (
  id INT NOT NULL AUTO_INCREMENT,
  userid INT NOT NULL,
  lapid INT NOT NULL,
  kab INT NOT NULL,
  timestart INT NOT NULL DEFAULT 0,
  timestop INT NOT NULL DEFAULT 0,
  komm MEDIUMTEXT,
  autor INT,
  pass INT,
  PRIMARY KEY (id),
  KEY lapid (lapid),
  KEY timestart (timestart),
  KEY timestop (timestop)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO hosts (lapid) VALUES (900001), (900002);
